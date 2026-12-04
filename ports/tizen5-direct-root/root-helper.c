/*
 * Vetro root helper for Tizen 5.
 * Unix-domain socket command executor with peer credentials, process-group
 * timeouts and bounded output. Runs as root; the Vetro service connects as
 * uid 5001 with the User::Pkg::vetrotvapp SMACK label.
 *
 * Protocol (big-endian):
 *   request:  u32 command_length, u32 timeout_ms, command bytes
 *   response: u32 exit_code, u32 flags, u32 stdout_length, u32 stderr_length,
 *             stdout bytes, stderr bytes
 *   flags: bit 0 timed out, bit 1 output truncated
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define SOCKET_DIR "/opt/usr/home/owner/share/vetro-root"
#define SOCKET_PATH SOCKET_DIR "/control.sock"
#define LOG_PATH SOCKET_DIR "/helper.log"
#define OWNER_UID 5001
#define MAX_COMMAND (1024 * 1024)
#define MAX_OUTPUT (8 * 1024 * 1024)
#define FLAG_TIMEOUT 1u
#define FLAG_TRUNCATED 2u
#define DEFAULT_TIMEOUT_MS 30000u
#define MAX_TIMEOUT_MS 300000u

static FILE *log_file = NULL;

static void log_message(const char *fmt, ...) {
    if (!log_file) return;
    va_list ap;
    va_start(ap, fmt);
    vfprintf(log_file, fmt, ap);
    va_end(ap);
    fputc('\n', log_file);
    fflush(log_file);
}

static long long monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int write_all(int fd, const void *data, size_t size) {
    const char *p = data;
    while (size > 0) {
        ssize_t n = write(fd, p, size);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        p += n;
        size -= (size_t)n;
    }
    return 0;
}

static int read_all(int fd, void *data, size_t size) {
    char *p = data;
    while (size > 0) {
        ssize_t n = read(fd, p, size);
        if (n == 0) return -1;
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        p += n;
        size -= (size_t)n;
    }
    return 0;
}

static int send_response(int fd, uint32_t code, uint32_t flags,
                         const char *out, size_t out_len,
                         const char *err, size_t err_len) {
    uint32_t header[4];
    header[0] = htonl(code);
    header[1] = htonl(flags);
    header[2] = htonl((uint32_t)out_len);
    header[3] = htonl((uint32_t)err_len);
    if (write_all(fd, header, sizeof(header)) != 0) return -1;
    if (out_len && write_all(fd, out, out_len) != 0) return -1;
    if (err_len && write_all(fd, err, err_len) != 0) return -1;
    return 0;
}

static int append_output(char **buffer, size_t *length, size_t *capacity,
                         const char *data, size_t size, int *truncated) {
    size_t room = MAX_OUTPUT - *length;
    if (size > room) {
        size = room;
        *truncated = 1;
    }
    if (*length + size > *capacity) {
        size_t next = *capacity * 2;
        if (next < *length + size + 4096) next = *length + size + 4096;
        if (next > MAX_OUTPUT) next = MAX_OUTPUT;
        char *grown = realloc(*buffer, next);
        if (!grown) return -1;
        *buffer = grown;
        *capacity = next;
    }
    if (size) memcpy(*buffer + *length, data, size);
    *length += size;
    return 0;
}

static int execute_command(const char *command, uint32_t timeout_ms,
                           char **out_buffer, size_t *out_length,
                           char **err_buffer, size_t *err_length,
                           uint32_t *flags) {
    int out_pipe[2], err_pipe[2];
    *out_buffer = NULL;
    *err_buffer = NULL;
    *out_length = 0;
    *err_length = 0;
    *flags = 0;
    if (pipe(out_pipe) != 0 || pipe(err_pipe) != 0) {
        log_message("pipe: %s", strerror(errno));
        return -1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        log_message("fork: %s", strerror(errno));
        close(out_pipe[0]); close(out_pipe[1]);
        close(err_pipe[0]); close(err_pipe[1]);
        return -1;
    }
    if (pid == 0) {
        setpgid(0, 0);
        prctl(PR_SET_PDEATHSIG, SIGKILL);
        close(out_pipe[0]); close(err_pipe[0]);
        dup2(out_pipe[1], STDOUT_FILENO);
        dup2(err_pipe[1], STDERR_FILENO);
        close(out_pipe[1]); close(err_pipe[1]);
        execl("/bin/bash", "bash", "-c", command, (char *)NULL);
        _exit(127);
    }
    close(out_pipe[1]);
    close(err_pipe[1]);
    fcntl(out_pipe[0], F_SETFL, O_NONBLOCK);
    fcntl(err_pipe[0], F_SETFL, O_NONBLOCK);

    size_t out_cap = 65536, err_cap = 65536;
    char *out = malloc(out_cap), *err = malloc(err_cap);
    if (!out || !err) {
        free(out); free(err);
        kill(-pid, SIGKILL);
        waitpid(pid, NULL, 0);
        return -1;
    }
    int out_open = 1, err_open = 1, timed_out = 0, truncated = 0;
    long long deadline = monotonic_ms() + timeout_ms;

    while (out_open || err_open) {
        struct pollfd fds[2];
        int count = 0, out_index = -1, err_index = -1;
        if (out_open) { out_index = count; fds[count].fd = out_pipe[0]; fds[count].events = POLLIN; fds[count].revents = 0; count++; }
        if (err_open) { err_index = count; fds[count].fd = err_pipe[0]; fds[count].events = POLLIN; fds[count].revents = 0; count++; }
        long long remain = deadline - monotonic_ms();
        if (remain <= 0) { timed_out = 1; break; }
        int ready = poll(fds, (nfds_t)count, (int)remain);
        if (ready < 0) {
            if (errno == EINTR) continue;
            timed_out = 1; break;
        }
        if (ready == 0) { timed_out = 1; break; }
        if (out_open && (fds[out_index].revents & (POLLIN | POLLHUP | POLLERR))) {
            char chunk[65536];
            ssize_t n = read(out_pipe[0], chunk, sizeof(chunk));
            if (n > 0) append_output(&out, out_length, &out_cap, chunk, (size_t)n, &truncated);
            else if (n == 0) { out_open = 0; close(out_pipe[0]); }
            else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) { out_open = 0; close(out_pipe[0]); }
        }
        if (err_open && (fds[err_index].revents & (POLLIN | POLLHUP | POLLERR))) {
            char chunk[65536];
            ssize_t n = read(err_pipe[0], chunk, sizeof(chunk));
            if (n > 0) append_output(&err, err_length, &err_cap, chunk, (size_t)n, &truncated);
            else if (n == 0) { err_open = 0; close(err_pipe[0]); }
            else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) { err_open = 0; close(err_pipe[0]); }
        }
    }
    if (timed_out) kill(-pid, SIGKILL);
    if (out_open) close(out_pipe[0]);
    if (err_open) close(err_pipe[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    int code;
    if (timed_out) code = 124;
    else if (WIFEXITED(status)) code = WEXITSTATUS(status);
    else if (WIFSIGNALED(status)) code = 128 + WTERMSIG(status);
    else code = 1;
    *flags = (timed_out ? FLAG_TIMEOUT : 0u) | (truncated ? FLAG_TRUNCATED : 0u);
    *out_buffer = out;
    *err_buffer = err;
    return code;
}

static int peer_allowed(int fd) {
    struct ucred credentials;
    socklen_t length = sizeof(credentials);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &credentials, &length) != 0) return 0;
    if (credentials.uid == 0) return 1;
    if (credentials.uid != OWNER_UID) return 0;
    char path[64], label[256];
    snprintf(path, sizeof(path), "/proc/%d/attr/current", (int)credentials.pid);
    int file = open(path, O_RDONLY);
    if (file < 0) return 0;
    ssize_t n = read(file, label, sizeof(label) - 1);
    close(file);
    if (n <= 0) return 0;
    label[n] = 0;
    for (ssize_t i = 0; i < n; i++) {
        if (label[i] == '\0' || label[i] == '\n') { label[i] = 0; break; }
    }
    return strncmp(label, "User::Pkg::vetrotvapp", 21) == 0;
}

static int serve_client(int client) {
    for (;;) {
        uint32_t header[2];
        if (read_all(client, header, sizeof(header)) != 0) return 0;
        uint32_t command_length = ntohl(header[0]);
        uint32_t timeout_ms = ntohl(header[1]);
        if (command_length == 0 || command_length > MAX_COMMAND) {
            const char *error = "invalid command length";
            send_response(client, 126, 0, NULL, 0, error, strlen(error));
            return 0;
        }
        if (timeout_ms == 0) timeout_ms = DEFAULT_TIMEOUT_MS;
        if (timeout_ms < 1000) timeout_ms = 1000;
        if (timeout_ms > MAX_TIMEOUT_MS) timeout_ms = MAX_TIMEOUT_MS;
        char *command = malloc(command_length + 1);
        if (!command) return -1;
        if (read_all(client, command, command_length) != 0) {
            free(command);
            return 0;
        }
        command[command_length] = 0;
        char *out = NULL, *err = NULL;
        size_t out_length = 0, err_length = 0;
        uint32_t flags = 0;
        int code = execute_command(command, timeout_ms, &out, &out_length, &err, &err_length, &flags);
        if (code < 0) {
            const char *error = "helper execution failure";
            code = 126;
            err = (char *)error;
            err_length = strlen(error);
        }
        log_message("command length=%u code=%d flags=%u out=%zu err=%zu",
                    command_length, code, flags, out_length, err_length);
        int result = send_response(client, (uint32_t)code, flags, out, out_length, err, err_length);
        if (out != NULL) free(out);
        if (err != NULL && err != (char *)"helper execution failure") free(err);
        free(command);
        if (result != 0) return 0;
    }
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    mkdir(SOCKET_DIR, 0700);
    chown(SOCKET_DIR, OWNER_UID, 0);
    chmod(SOCKET_DIR, 0700);
    unlink(SOCKET_PATH);
    log_file = fopen(LOG_PATH, "a");
    if (!log_file) {
        fprintf(stderr, "cannot open %s: %s\n", LOG_PATH, strerror(errno));
    } else {
        log_message("socket helper start pid=%d", (int)getpid());
    }

    int server = socket(AF_UNIX, SOCK_STREAM, 0);
    if (server < 0) {
        log_message("socket: %s", strerror(errno));
        return 1;
    }
    struct sockaddr_un address;
    memset(&address, 0, sizeof(address));
    address.sun_family = AF_UNIX;
    strncpy(address.sun_path, SOCKET_PATH, sizeof(address.sun_path) - 1);
    if (bind(server, (struct sockaddr *)&address, sizeof(address)) != 0) {
        log_message("bind: %s", strerror(errno));
        close(server);
        return 1;
    }
    chown(SOCKET_PATH, OWNER_UID, 0);
    chmod(SOCKET_PATH, 0600);
    if (listen(server, 4) != 0) {
        log_message("listen: %s", strerror(errno));
        close(server);
        return 1;
    }
    for (;;) {
        int client = accept(server, NULL, NULL);
        if (client < 0) {
            if (errno == EINTR) continue;
            log_message("accept: %s", strerror(errno));
            usleep(100000);
            continue;
        }
        if (!peer_allowed(client)) {
            const char *error = "unauthorized peer";
            send_response(client, 126, 0, NULL, 0, error, strlen(error));
            close(client);
            log_message("rejected peer");
            continue;
        }
        struct timeval receive_timeout = { 30, 0 };
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &receive_timeout, sizeof(receive_timeout));
        serve_client(client);
        close(client);
    }
}
