/* Reset a USB device via USBDEVFS_RESET.
 * Usage:
 *   usbreset /dev/bus/usb/002/002
 *   usbreset 2-1            (reads busnum/devnum from sysfs)
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <sys/ioctl.h>
#include <linux/usbdevice_fs.h>

int main(int argc, char **argv) {
    char path[128];
    if (argc != 2) {
        fprintf(stderr, "usage: %s /dev/bus/usb/BBB/DDD | <sysfs-name>\n", argv[0]);
        return 2;
    }
    if (argv[1][0] == '/') {
        snprintf(path, sizeof(path), "%s", argv[1]);
    } else {
        char file[160], buf[32];
        int bus = -1, dev = -1;
        snprintf(file, sizeof(file), "/sys/bus/usb/devices/%s/busnum", argv[1]);
        FILE *f = fopen(file, "r");
        if (f) { if (fgets(buf, sizeof(buf), f)) bus = atoi(buf); fclose(f); }
        snprintf(file, sizeof(file), "/sys/bus/usb/devices/%s/devnum", argv[1]);
        f = fopen(file, "r");
        if (f) { if (fgets(buf, sizeof(buf), f)) dev = atoi(buf); fclose(f); }
        if (bus < 0 || dev < 0) {
            fprintf(stderr, "cannot read bus/dev for %s\n", argv[1]);
            return 2;
        }
        snprintf(path, sizeof(path), "/dev/bus/usb/%03d/%03d", bus, dev);
    }
    int fd = open(path, O_WRONLY);
    if (fd < 0) {
        fprintf(stderr, "open %s: %s\n", path, strerror(errno));
        return 1;
    }
    int rc = ioctl(fd, USBDEVFS_RESET, 0);
    if (rc < 0) {
        fprintf(stderr, "USBDEVFS_RESET %s: %s\n", path, strerror(errno));
        close(fd);
        return 1;
    }
    printf("reset ok: %s\n", path);
    close(fd);
    return 0;
}
