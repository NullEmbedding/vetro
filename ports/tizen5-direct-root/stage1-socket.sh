#!/bin/bash
# Vetro USB stage1: root SSH + Unix-socket helper, then release the stick.
# Note: the TV runs this as inline `bash -c` content, so keep the original
# structure and do not rely on $0 being a file path.
export PATH=/bin:/sbin:/usr/bin:/usr/sbin
P2="${P2:-${0%/*}}"
OPT=/opt
CHANGED=0
MARKER=/tmp/.samsung-usb-rooted

log() { echo "$(date '+%F %T') $*" >> $OPT/etc/dropbear/install.log; }
hash_file() { /usr/bin/sha256sum "$1" 2>/dev/null | while read h rest; do echo "$h"; done; }
copy_changed() {
    src=$1 dst=$2 mode=$3
    if [ ! -f "$dst" ] || [ "$(hash_file "$src")" != "$(hash_file "$dst")" ]; then
        /usr/bin/install -m "$mode" "$src" "$dst.new" || return 1
        /usr/bin/mv -f "$dst.new" "$dst" || return 1
        CHANGED=1
    fi
}

[ -r "$P2/dropbearmulti" ] || exit 1
# Atomic boot guard: several media workers can race through the vulnerable
# directory before p1 is detached. Exactly one stage proceeds.
mkdir "$MARKER" 2>/dev/null || exit 0
# Detach the trigger before doing slower hashing/service work.
umount -l /opt/media/USBDriveA1 2>/dev/null || true

mkdir -p $OPT/bin $OPT/etc/dropbear /run/systemd/system || exit 1
chmod 700 $OPT/etc/dropbear
log "stage acquired boot guard; p1 detached"

copy_changed "$P2/dropbearmulti" $OPT/bin/dropbearmulti 755 || exit 1
# Expose Dropbear's scp applet; the unit below puts /opt/bin on PATH so both
# remote scp and interactive sessions can find it.
ln -sf dropbearmulti $OPT/bin/scp 2>/dev/null || true
copy_changed "$P2/authorized_keys" $OPT/etc/dropbear/authorized_keys 600 || exit 1
# Preserve server identity after first install; only seed absent host keys.
[ -s $OPT/etc/dropbear/dropbear_host_ed25519 ] || /usr/bin/install -m 600 "$P2/dropbear_host_ed25519" $OPT/etc/dropbear/dropbear_host_ed25519
[ -s $OPT/etc/dropbear/dropbear_host_rsa ] || /usr/bin/install -m 600 "$P2/dropbear_host_rsa" $OPT/etc/dropbear/dropbear_host_rsa
chmod 600 $OPT/etc/dropbear/authorized_keys $OPT/etc/dropbear/dropbear_host_ed25519 $OPT/etc/dropbear/dropbear_host_rsa

cat > /run/systemd/system/dropbear-root.service.new <<'UNIT'
[Unit]
Description=Dropbear root SSH from USB bootstrap
After=network.target

[Service]
Type=simple
Environment=PATH=/opt/bin:/opt/tv-toolbox/bin:/usr/bin:/bin
ExecStart=/opt/bin/dropbearmulti dropbear -F -r /opt/etc/dropbear/dropbear_host_ed25519 -r /opt/etc/dropbear/dropbear_host_rsa -p 0.0.0.0:22 -s -g
Restart=always
RestartSec=2
UNIT
/usr/bin/mv -f /run/systemd/system/dropbear-root.service.new /run/systemd/system/dropbear-root.service
systemctl daemon-reload

if systemctl is-active --quiet dropbear-root.service; then
    [ "$CHANGED" = 0 ] || systemctl restart dropbear-root.service
else
    for pid in $(pgrep -f '^/opt/bin/dropbearmulti dropbear ' 2>/dev/null); do kill "$pid" 2>/dev/null || true; done
    /bin/sleep 1
    systemctl start dropbear-root.service
fi

if ! systemctl is-active --quiet dropbear-root.service; then
    log "dropbear service failed; will retry next boot"
    exit 1
fi
if ! netstat -tln 2>/dev/null | grep -q ':22 '; then
    log "dropbear has no port-22 listener; will retry next boot"
    exit 1
fi
log "dropbear active; changed=$CHANGED"

# Vetro direct-root socket helper: install and supervise.
mkdir -p /opt/vetro-direct
copy_changed "$P2/helper" /opt/vetro-direct/vetro-root-helper 755 || true
/bin/chmod 755 /opt/vetro-direct/vetro-root-helper 2>/dev/null || true
if [ -x /opt/vetro-direct/vetro-root-helper ]; then
    cat > /run/systemd/system/vetro-root-helper.service.new <<'UNIT'
[Unit]
Description=Vetro root helper
After=network.target

[Service]
Type=simple
ExecStart=/opt/vetro-direct/vetro-root-helper
Restart=always
RestartSec=1
Nice=-5

[Install]
WantedBy=multi-user.target
UNIT
    /usr/bin/mv -f /run/systemd/system/vetro-root-helper.service.new /run/systemd/system/vetro-root-helper.service
    systemctl daemon-reload
    systemctl restart vetro-root-helper.service || log "root helper service failed"
    log "root helper service started"
fi

# Firmware update freeze: keep an OTA from replacing this root setup.
# Optional: the script comes from p2 on the first boot, then persists in /opt.
# With no script present this block is a no-op.
if [ -r "$P2/update-freeze.sh" ]; then
    mkdir -p /opt/tv-update-freeze
    copy_changed "$P2/update-freeze.sh" /opt/tv-update-freeze/update-freeze.sh 755 || true
fi
if [ -x /opt/tv-update-freeze/update-freeze.sh ]; then
    /opt/tv-update-freeze/update-freeze.sh apply >>/opt/tv-update-freeze/apply.log 2>&1 \
        || log "update freeze failed (see /opt/tv-update-freeze/apply.log)"
fi

# Release the stick after this inline script has finished, so the TV never has
# it mounted when it enters standby. Best effort: if a mount is busy, leave it
# and the user can pull the stick instead.
/usr/bin/setsid /bin/bash -c '
    /bin/sleep 25
    disk=$(/usr/bin/findmnt -n -o SOURCE -T /opt/media/USBDriveA2 2>/dev/null)
    disk=${disk%[0-9]}
    released=1
    /bin/umount /opt/media/USBDriveA1 2>/dev/null || released=0
    /bin/umount /opt/media/USBDriveA2 2>/dev/null || released=0
    if [ "$released" = 1 ] && [ -n "$disk" ] && [ -e "/sys/block/${disk##*/}/device/delete" ]; then
        echo 1 > "/sys/block/${disk##*/}/device/delete" 2>/dev/null
    fi
' >/dev/null 2>&1 < /dev/null &
exit 0
