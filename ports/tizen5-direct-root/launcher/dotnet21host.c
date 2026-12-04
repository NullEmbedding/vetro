/* Minimal .NET Core 2.1 host for the Vetro launcher on the Tizen TV.
 * Uses the TV's own libcoreclr.so and 2.1.4 assemblies. */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <dirent.h>
#include <dlfcn.h>
#include <unistd.h>
#include <limits.h>

typedef int (*coreclr_initialize_fn)(const char *, const char *, int,
    const char **, const char **, void **, unsigned int *);
typedef int (*coreclr_execute_assembly_fn)(void *, unsigned int, int,
    const char **, const char *, unsigned int *);
typedef int (*coreclr_shutdown_fn)(void *, unsigned int);

static char *append_alloc(char *buffer, size_t *used, size_t *cap, const char *text) {
    size_t n = strlen(text);
    if (*used + n + 2 > *cap) {
        *cap = (*cap + n + 4096) * 2;
        buffer = realloc(buffer, *cap);
        if (!buffer) return NULL;
    }
    if (*used) buffer[(*used)++] = ':';
    memcpy(buffer + *used, text, n);
    *used += n;
    buffer[*used] = 0;
    return buffer;
}

static char *make_tpa(const char *runtime, const char *app) {
    DIR *dir = opendir(runtime);
    if (!dir) return NULL;
    size_t cap = 65536, used = 0;
    char *buffer = calloc(1, cap);
    if (!buffer) { closedir(dir); return NULL; }
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        size_t n = strlen(entry->d_name);
        if (n < 5 || strcmp(entry->d_name + n - 4, ".dll") != 0) continue;
        if (n > 7 && strcmp(entry->d_name + n - 7, ".ni.dll") == 0) continue;
        char path[PATH_MAX];
        snprintf(path, sizeof(path), "%s/%s", runtime, entry->d_name);
        buffer = append_alloc(buffer, &used, &cap, path);
        if (!buffer) { closedir(dir); return NULL; }
    }
    closedir(dir);
    buffer = append_alloc(buffer, &used, &cap, app);
    return buffer;
}

static char *dir_of(const char *path) {
    char *copy = strdup(path);
    char *slash = strrchr(copy, '/');
    if (slash) *slash = 0; else strcpy(copy, ".");
    return copy;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: %s <managed.dll> [args...]\n", argv[0]);
        return 2;
    }
    const char *runtime = "/usr/share/dotnet/shared/Microsoft.NETCore.App/2.1.4";
    char *app = realpath(argv[1], NULL);
    if (!app) { perror("assembly"); return 2; }

    char libpath[PATH_MAX];
    snprintf(libpath, sizeof(libpath), "%s/libcoreclr.so", runtime);
    void *lib = dlopen(libpath, RTLD_NOW | RTLD_GLOBAL);
    if (!lib) { fprintf(stderr, "dlopen: %s\n", dlerror()); return 2; }
    coreclr_initialize_fn initialize = (coreclr_initialize_fn)dlsym(lib, "coreclr_initialize");
    coreclr_execute_assembly_fn execute = (coreclr_execute_assembly_fn)dlsym(lib, "coreclr_execute_assembly");
    coreclr_shutdown_fn shutdown_fn = (coreclr_shutdown_fn)dlsym(lib, "coreclr_shutdown");
    if (!initialize || !execute) { fprintf(stderr, "coreclr symbols missing\n"); return 2; }

    char *tpa = make_tpa(runtime, app);
    char *appdir = dir_of(app);
    if (!tpa || !appdir) { fprintf(stderr, "out of memory\n"); return 2; }
    char *native = malloc(strlen(runtime) + strlen(appdir) + 64);
    sprintf(native, "%s:%s:/usr/lib:/lib", runtime, appdir);

    const char *keys[] = {
        "TRUSTED_PLATFORM_ASSEMBLIES",
        "APP_PATHS",
        "APP_NI_PATHS",
        "NATIVE_DLL_SEARCH_DIRECTORIES",
        "APP_CONTEXT_BASE_DIRECTORY"
    };
    const char *values[] = { tpa, appdir, appdir, native, appdir };

    void *host = NULL;
    unsigned int domain = 0;
    int rc = initialize(argv[0], "VetroLauncher", 5, keys, values, &host, &domain);
    if (rc != 0) {
        fprintf(stderr, "coreclr_initialize failed: 0x%08x\n", rc);
        return 1;
    }
    const char **managed_argv = calloc((size_t)(argc > 1 ? argc - 1 : 1), sizeof(char *));
    for (int i = 2; i < argc; i++) managed_argv[i - 2] = argv[i];
    unsigned int exit_code = 0;
    rc = execute(host, domain, argc - 2, managed_argv, app, &exit_code);
    if (rc != 0) fprintf(stderr, "coreclr_execute_assembly failed: 0x%08x\n", rc);
    if (shutdown_fn) shutdown_fn(host, domain);
    free(managed_argv);
    free(native);
    free(appdir);
    free(tpa);
    free(app);
    return (int)exit_code;
}
