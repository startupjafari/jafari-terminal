#!/usr/bin/env bash
# Real-window benchmark of Jafari Terminal Desktop (Phase 8, TEST_STRATEGY §5).
# Linux/X11 (WSLg: GDK_BACKEND=x11). Needs the OpenSSH fixture
# (scripts/ssh-fixture.sh up) and a release build (target/release/jafari-terminal,
# or under CARGO_TARGET_DIR).
#
#   [RENDERER=auto|webgl|dom] [BIN=…] [FIXTURE_ENV=…] tests/performance/bench-window.sh <N> [out.json]
#
# One fresh app instance per run, on a copy of a seeded home:
#   1. cold start: process start → first frame with data ("ui ready" in the log)
#   2. idle: PSS of all app processes and CPU over 30 s, 15 s after start
#   3. opens workspace "bench <N>" (N SSH tabs, auto-connect) from the palette,
#      waits for N established connections, settles, measures PSS/CPU again
#   4. visits every tab once (terminals are created on first show), measures
#   5. intensive output in the active tab: `time seq 1 2000000` (~14.9 MB),
#      timed by the shell on the server, peak PSS sampled during the flood
#   6. closes the window; checks no process and no SSH connection is left
set -euo pipefail
cd "$(dirname "$0")/../.."

N="${1:?usage: bench-window.sh <1|5|10|30> [out.json]}"
OUT="${2:-}"
case "$N" in 1) WS=01 ;; 5) WS=05 ;; 10) WS=10 ;; 30) WS=30 ;; *) echo "N must be 1, 5, 10 or 30" >&2; exit 2 ;; esac

# shellcheck disable=SC1091
source "${FIXTURE_ENV:-target/ssh-fixture/env}"
BIN="${BIN:-${CARGO_TARGET_DIR:-target}/release/jafari-terminal}"
XD=tests/manual/xdrive.py
WORK="$(mktemp -d)"
trap 'pkill -x jafari-terminal 2>/dev/null || true; rm -rf "$WORK"' EXIT

# Seeded home (profile with agent auth, host key, workspaces).
ssh-keyscan -p "$JAFARI_TERMINAL_SSH_ADDR_PORT" -t ed25519,ecdsa,rsa "$JAFARI_TERMINAL_SSH_ADDR_HOST" >"$WORK/keyscan" 2>/dev/null
cargo run -q --release -p jafari-core --example seed_bench -- \
  "$WORK/home" "$JAFARI_TERMINAL_SSH_ADDR_HOST" "$JAFARI_TERMINAL_SSH_ADDR_PORT" "$JAFARI_TERMINAL_SSH_USER" "$WORK/keyscan" \
  "${RENDERER:-auto}" >/dev/null

pgrep -x jafari-terminal >/dev/null && { echo "another jafari-terminal is running; close it first" >&2; exit 1; }

app_pids() { local root=$1; echo "$root"; for c in $(cat /proc/"$root"/task/*/children 2>/dev/null); do app_pids "$c"; done; }
pss_mib() { # PSS of the app and its WebKit processes, excluding shells (none here: SSH only)
  local t=0; for p in $(app_pids "$1"); do
    [ -r /proc/$p/smaps_rollup ] && t=$((t + $(awk '/^Pss:/{print $2}' /proc/$p/smaps_rollup)))
  done; awk -v t="$t" 'BEGIN { printf "%.1f", t/1024 }'; }
cpu_ticks() { local t=0; for p in $(app_pids "$1"); do
    [ -r /proc/$p/stat ] && t=$((t + $(awk '{print $14+$15}' /proc/$p/stat)))
  done; echo $t; }
cpu_pct() { # average CPU % of one core over $2 seconds
  local a b; a=$(cpu_ticks "$1"); per_proc "$1" >"$WORK/ticks.a"; sleep "$2"
  b=$(cpu_ticks "$1"); per_proc "$1" >"$WORK/ticks.b"
  awk -v d="$((b-a))" -v hz="$(getconf CLK_TCK)" -v s="$2" 'BEGIN { printf "%.2f", d*100/(hz*s) }'; }
per_proc() { # "<pid> <name> <ticks> <pss KiB>" per process
  for p in $(app_pids "$1"); do
    [ -r /proc/$p/stat ] || continue
    echo "$p $(cut -c1-15 /proc/$p/comm | tr ' ' _) $(awk '{print $14+$15}' /proc/$p/stat) $(awk '/^Pss:/{print $2}' /proc/$p/smaps_rollup)"
  done; }
split() { # the last cpu_pct window by process: {"main": [PSS MiB, CPU %], "WebKitWebProces": …}
  awk -v hz="$(getconf CLK_TCK)" -v secs="$1" 'NR==FNR { t[$1]=$3; next }
    { n=($1=='"$PID"') ? "main" : $2; c=($1 in t) ? ($3-t[$1])*100/(hz*secs) : 0
      pss[n]+=$4/1024; cpu[n]+=c }
    END { printf "{"; s=""; for (n in pss) { printf "%s\"%s\": [%.1f, %.2f]", s, n, pss[n], cpu[n]; s=", " } printf "}" }' \
    "$WORK/ticks.a" "$WORK/ticks.b"; }
conns() { ss -Htn state established "( dport = :$JAFARI_TERMINAL_SSH_ADDR_PORT )" 2>/dev/null | wc -l; }

T0=$(date +%s.%N)
# WebView storage (localStorage, HTTP cache) lives in the XDG data dir, not in
# the profile: keep it in the run's folder too, so no run inherits another's
# (or the desktop user's) localStorage.
XDG_DATA_HOME="$WORK/xdg-data" \
  JAFARI_TERMINAL_HOME="$WORK/home" JAFARI_TERMINAL_NO_KEYCHAIN=1 GDK_BACKEND=x11 "$BIN" >/dev/null 2>&1 &
PID=$!
for _ in $(seq 200); do grep -qs "ui ready" "$WORK"/home/logs/jafari-terminal*.log && break; sleep 0.05; done
READY_LINE=$(grep -h "ui ready" "$WORK"/home/logs/jafari-terminal*.log | head -1)
START_LINE=$(grep -h "Jafari Terminal starting" "$WORK"/home/logs/jafari-terminal*.log | head -1)
COLD_MS=$(python3 -c "
import sys,datetime
ts='$READY_LINE'.split()[0].rstrip('Z')[:26]
t=datetime.datetime.fromisoformat(ts).replace(tzinfo=datetime.timezone.utc).timestamp()
print(round((t-$T0)*1000))")
CORE_MS=$(python3 -c "
import datetime
ts='$START_LINE'.split()[0].rstrip('Z')[:26]
t=datetime.datetime.fromisoformat(ts).replace(tzinfo=datetime.timezone.utc).timestamp()
print(round((t-$T0)*1000))")
NAV_MS=$(echo "$READY_LINE" | sed -E 's/.*ui ready ([0-9]+) ms.*/\1/')

sleep 15
IDLE_PSS=$(pss_mib $PID); IDLE_CPU=$(cpu_pct $PID 30); IDLE_SPLIT=$(split 30)

# Open the workspace through the command palette (keyboard only).
$XD key p ctrl shift; sleep 0.6
$XD type "workspace bench $WS"; sleep 0.6
$XD key Return
T_OPEN=$(date +%s.%N)
for _ in $(seq 600); do [ "$(conns)" -ge "$N" ] && break; sleep 0.1; done
CONNECTED=$(conns)
CONNECT_S=$(awk -v a="$T_OPEN" -v b="$(date +%s.%N)" 'BEGIN { printf "%.2f", b-a }')
sleep 15
LOAD_PSS=$(pss_mib $PID); LOAD_CPU=$(cpu_pct $PID 30); LOAD_SPLIT=$(split 30)

# Visit every tab once (each terminal is created lazily on first show),
# back to the first one, then measure again.
for _ in $(seq "$N"); do $XD key Tab ctrl; sleep 0.25; done
sleep 15
VISITED_PSS=$(pss_mib $PID); VISITED_CPU=$(cpu_pct $PID 30); VISITED_SPLIT=$(split 30)

# Intensive output in the active tab: ~14.9 MB through SSH → xterm. The shell
# on the server times it (the time includes waiting for our flow control).
docker exec "$JAFARI_TERMINAL_SSH_BASTION_CONTAINER" rm -f /tmp/nx-flood.txt
$XD type "clear; TIMEFORMAT=%R; { time seq 1 2000000; } 2>/tmp/nx-flood.txt\n"
PEAK=$VISITED_PSS
for _ in $(seq 1200); do
  p=$(pss_mib $PID); PEAK=$(echo "if ($p > $PEAK) $p else $PEAK" | bc)
  docker exec "$JAFARI_TERMINAL_SSH_BASTION_CONTAINER" test -s /tmp/nx-flood.txt && break
  sleep 0.25
done
FLOOD_S=$(docker exec "$JAFARI_TERMINAL_SSH_BASTION_CONTAINER" cat /tmp/nx-flood.txt | tr -d '\r\n')
$XD shot "$WORK/flood.png" >/dev/null 2>&1 || true
[ -n "$OUT" ] && cp "$WORK/flood.png" "${OUT%.json}.png" 2>/dev/null || true
sleep 5
AFTER_PSS=$(pss_mib $PID)

# Close and check leftovers.
$XD close; for _ in $(seq 100); do kill -0 $PID 2>/dev/null || break; sleep 0.1; done
sleep 1
# The app and its WebKit processes carry the seeded home in their environment
# (not in argv), so look there.
LEFT_PROCS=$(grep -lsa "JAFARI_TERMINAL_HOME=$WORK/home" /proc/[0-9]*/environ 2>/dev/null | wc -l || true)
LEFT_CONNS=$(conns)

GL=$( (grep -ho "WebGL renderer: .*" "$WORK"/home/logs/jafari-terminal*.log || echo "not probed") | head -1 | sed 's/"/\x27/g; s/\\//g')
RESULT=$(cat <<EOF
{"sessions": $N, "renderer": "${RENDERER:-auto}", "gl": "$GL", "connected": $CONNECTED, "cold_start_ms": $COLD_MS, "to_core_log_ms": $CORE_MS, "nav_to_ready_ms": $NAV_MS,
 "idle_pss_mib": $IDLE_PSS, "idle_cpu_pct": $IDLE_CPU,
 "connect_all_s": $CONNECT_S, "load_pss_mib": $LOAD_PSS, "load_cpu_pct": $LOAD_CPU,
 "visited_pss_mib": $VISITED_PSS, "visited_cpu_pct": $VISITED_CPU,
 "idle_by_process": $IDLE_SPLIT, "load_by_process": $LOAD_SPLIT, "visited_by_process": $VISITED_SPLIT,
 "flood_s": $FLOOD_S, "flood_peak_pss_mib": $PEAK, "after_flood_pss_mib": $AFTER_PSS,
 "left_processes": $LEFT_PROCS, "left_connections": $LEFT_CONNS}
EOF
)
echo "$RESULT"
[ -n "$OUT" ] && echo "$RESULT" >"$OUT"
exit 0
