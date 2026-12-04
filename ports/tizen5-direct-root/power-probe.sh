#!/bin/bash
# Persistent power/standby probe for the Tizen 5 Q6DR.
# Run as root on a rooted boot, before the standby attempt:
#   setsid nohup /opt/vetro-direct/power-probe.sh >/dev/null 2>&1 &
# The log survives reboots because it is under /opt.
#
# It samples once per second, and 10x at 200 ms as soon as deviced enters D,
# which is the transition we need to see. The log is bounded.

export PATH=/bin:/sbin:/usr/bin:/usr/sbin
LOG=${POWER_PROBE_LOG:-/opt/vetro-direct/power-probe.log}
MAX_LINES=${POWER_PROBE_MAX_LINES:-6000}
API=http://127.0.0.1:8001/api/v2/

mkdir -p "$(dirname "$LOG")" 2>/dev/null || exit 1

sample() {
    local d state api
    d=$(pgrep -x deviced | head -1)
    state=$(awk '{print $3}' "/proc/$d/stat" 2>/dev/null)
    api=$(curl -s --max-time 1 "$API" 2>/dev/null | tr ',' '\n' | grep -o '"PowerState":"[^"]*"' | head -1)
    {
        echo "=== $(date '+%F %T') uptime=$(cut -d. -f1 /proc/uptime) deviced=${d:-none} state=${state:-?} $api"
        if [ -n "$d" ]; then
            for t in /proc/$d/task/*; do
                [ -e "$t/stat" ] || continue
                echo "  thread ${t##*/} $(awk '{print $3}' "$t/stat" 2>/dev/null) wchan=$(cat "$t/wchan" 2>/dev/null)"
            done
        fi
        echo "  D: $(ps -eo pid,stat,comm 2>/dev/null | awk '$2 ~ /^D/ {print $1":"$3}' | tr '\n' ' ')"
        echo "  umount: $(ps -eo pid,stat,args 2>/dev/null | awk '/[u]mount/ {print $1":"$2":"$3}' | tr '\n' ' ')"
        echo "  ps_umount: $(ps -o pid,stat,args -p "$(pgrep -x ps_umount | head -1)" 2>/dev/null | tail -1)"
        echo "  mounts: $(grep -E 'USBDrive|/dev/sd' /proc/mounts 2>/dev/null | tr '\n' ' ')"
        echo "  sda: $(awk '$4 ~ /^sd/ {print $4}' /proc/partitions 2>/dev/null | tr '\n' ' ')"
        echo "  power: $(cat /sys/power/state 2>/dev/null) wakeup_count=$(cat /sys/power/wakeup_count 2>/dev/null)"
        echo "  kdbus_timeouts: $(dmesg 2>/dev/null | grep -c 'kdbus: timeout')"
        echo "  dmesg: $(dmesg 2>/dev/null | tail -3 | tr '\n' '|')"
    } >> "$LOG" 2>/dev/null
}

bound_log() {
    local n
    n=$(wc -l < "$LOG" 2>/dev/null || echo 0)
    if [ "${n:-0}" -gt "$MAX_LINES" ]; then
        tail -n "$MAX_LINES" "$LOG" > "$LOG.tmp" 2>/dev/null && mv -f "$LOG.tmp" "$LOG"
    fi
}

while :; do
    d=$(pgrep -x deviced | head -1)
    state=$(awk '{print $3}' "/proc/$d/stat" 2>/dev/null)
    sample
    if [ "$state" = "D" ]; then
        # The interesting moment: take a burst around the transition.
        for i in 1 2 3 4 5 6 7 8 9 10; do
            sleep 0.2
            sample
        done
    else
        sleep 1
    fi
    bound_log
done
