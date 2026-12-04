#!/bin/bash
# Root-side command executor for the Vetro direct-root adapter.
# Protocol: "id|timeout_ms|base64(command)\n" on cmd FIFO.
# Response: "id|exit_code|timed_out|base64(stdout)|base64(stderr)\n" on res FIFO.
DIR=/opt/usr/home/owner/share/vetro-root
LOG=$DIR/helper.log
mkdir -p "$DIR" || exit 1
[ -p "$DIR/cmd" ] || mkfifo "$DIR/cmd" || exit 1
[ -p "$DIR/res" ] || mkfifo "$DIR/res" || exit 1
chown owner:users "$DIR" 2>/dev/null || true
chown owner:users "$DIR/cmd" "$DIR/res" 2>/dev/null || true
chmod 700 "$DIR"
chmod 600 "$DIR/cmd" "$DIR/res"
exec 3<>"$DIR/cmd"
exec 4<>"$DIR/res"
echo "$(date '+%F %T') helper start pid=$$" >> "$LOG"
while IFS='|' read -r id timeout b64 <&3; do
  [ -z "$id" ] && continue
  cmd=$(printf '%s\n' "$b64" | base64 -d 2>/dev/null)
  if [ -z "$cmd" ]; then
    printf '%s|125|0||%s\n' "$id" "$(printf 'empty command' | base64 | tr -d '\n')" >&4
    continue
  fi
  ts=$(( ${timeout:-30000} / 1000 ))
  [ "$ts" -lt 1 ] && ts=1
  out="/tmp/vetro-root-out.$$"
  err="/tmp/vetro-root-err.$$"
  flag="/tmp/vetro-root-timeout.$$"
  rm -f "$out" "$err" "$flag"
  /bin/bash -c "$cmd" >"$out" 2>"$err" &
  pid=$!
  ( sleep "$ts"; kill -9 "$pid" 2>/dev/null; echo 1 >"$flag" ) &
  watcher=$!
  wait "$pid"; rc=$?
  kill "$watcher" 2>/dev/null
  timed=0
  [ -f "$flag" ] && timed=1
  so=$(base64 "$out" 2>/dev/null | tr -d '\n')
  se=$(base64 "$err" 2>/dev/null | tr -d '\n')
  printf '%s|%s|%s|%s|%s\n' "$id" "$rc" "$timed" "$so" "$se" >&4
  echo "$(date '+%F %T') id=$id rc=$rc timed=$timed" >> "$LOG"
  rm -f "$out" "$err" "$flag"
done
echo "$(date '+%F %T') helper exit" >> "$LOG"
