#!/usr/bin/env bash
# Long-running check (Phase 8): N SSH sessions, each printing continuously
# (20 000 lines every 2 s, started by the fixture's login profile — no
# keyboard injection), PSS of all app processes sampled every minute.
#   tests/performance/soak.sh <minutes> [N=10] > soak.csv
# Same prerequisites as bench-window.sh. Prints "minute,pss_mib,cpu_pct,beat_age_s"
# (beat_age_s: seconds since the output loop last ran — proves output flows).
set -euo pipefail
cd "$(dirname "$0")/../.."
MIN="${1:?minutes}"; N="${2:-10}"
case "$N" in 1) WS=01 ;; 5) WS=05 ;; 10) WS=10 ;; 30) WS=30 ;; *) exit 2 ;; esac
# shellcheck disable=SC1091
source target/ssh-fixture/env
XD=tests/manual/xdrive.py
WORK="$(mktemp -d)"
trap 'pkill -x jafari-terminal 2>/dev/null || true; rm -rf "$WORK"' EXIT
ssh-keyscan -p "$JAFARI_TERMINAL_SSH_ADDR_PORT" -t ed25519 "$JAFARI_TERMINAL_SSH_ADDR_HOST" >"$WORK/keyscan" 2>/dev/null
cargo run -q --release -p jafari-core --example seed_bench -- \
  "$WORK/home" "$JAFARI_TERMINAL_SSH_ADDR_HOST" "$JAFARI_TERMINAL_SSH_ADDR_PORT" "$JAFARI_TERMINAL_SSH_USER" "$WORK/keyscan" >/dev/null
JAFARI_TERMINAL_HOME="$WORK/home" JAFARI_TERMINAL_NO_KEYCHAIN=1 GDK_BACKEND=x11 target/release/jafari-terminal >/dev/null 2>&1 &
PID=$!
for _ in $(seq 200); do grep -qs "ui ready" "$WORK"/home/logs/jafari-terminal*.log && break; sleep 0.05; done
# Output without keyboard injection: every login shell of the fixture runs
# the loop while the marker exists (undone on exit). Its heartbeat proves it.
B="$JAFARI_TERMINAL_SSH_BASTION_CONTAINER"
docker exec "$B" sh -c 'printf "while :; do seq 1 20000; date > /tmp/nx-soak.beat; sleep 2; done\n" > /tmp/nx-soak.sh
  cp /home/tester/.bash_profile /tmp/nx-profile.bak 2>/dev/null || touch /tmp/nx-profile.bak
  echo "[ -f /tmp/nx-soak.on ] && exec sh /tmp/nx-soak.sh" >> /home/tester/.bash_profile
  chown tester /home/tester/.bash_profile; touch /tmp/nx-soak.on; rm -f /tmp/nx-soak.beat'
trap 'docker exec "$B" sh -c "rm -f /tmp/nx-soak.on; cp /tmp/nx-profile.bak /home/tester/.bash_profile" || true; pkill -x jafari-terminal 2>/dev/null || true; rm -rf "$WORK"' EXIT
sleep 3
$XD key p ctrl shift; sleep 0.6; $XD type "workspace bench $WS"; sleep 0.6; $XD key Return
for _ in $(seq 60); do docker exec "$B" test -s /tmp/nx-soak.beat && break; sleep 1; done
docker exec "$B" test -s /tmp/nx-soak.beat || { echo "output loop did not start" >&2; exit 1; }
app_pids() { echo "$1"; for c in $(cat /proc/"$1"/task/*/children 2>/dev/null); do app_pids "$c"; done; }
pss() { local t=0; for p in $(app_pids "$PID"); do [ -r /proc/$p/smaps_rollup ] && t=$((t + $(awk '/^Pss:/{print $2}' /proc/$p/smaps_rollup))); done; echo "scale=1; $t/1024" | bc; }
ticks() { local t=0; for p in $(app_pids "$PID"); do [ -r /proc/$p/stat ] && t=$((t + $(awk '{print $14+$15}' /proc/$p/stat))); done; echo $t; }
echo "minute,pss_mib,cpu_pct,beat_age_s"
for m in $(seq 0 "$MIN"); do
  a=$(ticks); sleep 60; b=$(ticks)
  beat=$(docker exec "$JAFARI_TERMINAL_SSH_BASTION_CONTAINER" sh -c 'echo $(( $(date +%s) - $(date -r /tmp/nx-soak.beat +%s) ))')
  echo "$m,$(pss),$(echo "scale=1; ($b-$a)*100/($(getconf CLK_TCK)*60)" | bc),$beat"
done
docker exec "$B" rm -f /tmp/nx-soak.on
$XD close
for _ in $(seq 100); do kill -0 $PID 2>/dev/null || break; sleep 0.1; done
echo "left processes: $(grep -lsa "JAFARI_TERMINAL_HOME=$WORK/home" /proc/[0-9]*/environ 2>/dev/null | wc -l || true)"
