#!/usr/bin/env bash
# Run the fake SpringBoard shell and open a live browser viewer.
#
#   SIMUWEB_RUNTIME_ROOT="<iOS 27.2 RuntimeRoot>" scripts/play-fake-springboard.sh
#
# Optional: PORT (default 5190), LIVE_WORK (reuse a work dir), KEEP=1
# (keep the temporary work dir), LIVE_SECS (default 3600).
set -euo pipefail
cd "$(dirname "$0")/.."

: "${SIMUWEB_RUNTIME_ROOT:?Set SIMUWEB_RUNTIME_ROOT to the iOS 27.2 RuntimeRoot}"

app=".simuweb-x86/FakeSpringBoard.app"
if [ ! -x "$app/SimuWebShell" ]; then
  scripts/build-simulator-springboard.sh "$app" >/dev/null
fi

port="${PORT:-5190}"
created=0
cleaned=0
harness=""
viewer=""

if [ -n "${LIVE_WORK:-}" ]; then
  work="$LIVE_WORK"
else
  base="${TMPDIR:-/tmp}/opencode"
  mkdir -p "$base"
  work=$(mktemp -d "$base/simuweb-play.XXXXXX")
  rm -rf "$work"
  cp -cR .simuweb-x86/unkernel "$work" 2>/dev/null || cp -R .simuweb-x86/unkernel "$work"
  created=1
fi

mkdir -p artifacts
rm -rf "$work/FakeSpringBoard.app"
cp -R "$app" "$work/FakeSpringBoard.app"
rm -f "$work/simfb.ring" "$work/app-frames" "$work/app-path"

cleanup() {
  [ "$cleaned" = 1 ] && return
  cleaned=1
  [ -n "$viewer" ] && kill "$viewer" 2>/dev/null || true
  [ -n "$harness" ] && kill "$harness" 2>/dev/null || true
  [ -n "$harness" ] && wait "$harness" 2>/dev/null || true
  if [ "$created" = 1 ] && [ "${KEEP:-0}" != 1 ]; then
    rm -rf "$work"
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM

LIVE_WORK="$work" \
SIMUWEB_RUNTIME_ROOT="$SIMUWEB_RUNTIME_ROOT" \
LIVE_BOOT_SCRIPT=/Volumes/SystemRoot/work/run-app-simenv.sh \
LIVE_APP=/Volumes/SystemRoot/work/FakeSpringBoard.app/SimuWebShell \
LIVE_APP_FRAMES="${LIVE_APP_FRAMES:-90000}" \
LIVE_SECS="${LIVE_SECS:-3600}" \
LIVE_HOLD=0 \
LIVE_WATCH=0 \
LIVE_CONSOLE=/dev/shm/live-console.log \
LIVE_CACHE_IMG="${LIVE_CACHE_IMG:-$PWD/.simuweb-x86/unkernel/cache.img}" \
LIVE_LOG="artifacts/fake-springboard-live.log" \
  bash scripts/run-live-node.sh > artifacts/fake-springboard-live.out 2>&1 &
harness=$!

echo "Booting the WASM unkernel and the fake SpringBoard..."
for _ in $(seq 1 180); do
  if [ -s "$work/simfb.ring" ]; then
    break
  fi
  if ! kill -0 "$harness" 2>/dev/null; then
    echo "The harness exited before the ring appeared. See artifacts/fake-springboard-live.out" >&2
    exit 1
  fi
  sleep 0.5
done

if [ ! -s "$work/simfb.ring" ]; then
  echo "Timed out waiting for the shell. See artifacts/fake-springboard-live.out" >&2
  exit 1
fi

node scripts/fake-springboard-viewer.mjs --ring "$work/simfb.ring" --port "$port" &
viewer=$!
sleep 1

url="http://127.0.0.1:$port"
if [ "${NO_OPEN:-0}" != 1 ] && command -v open >/dev/null 2>&1; then
  open "$url" || true
fi

echo
echo "Fake SpringBoard is live at $url"
echo "Click the screen or press space to advance."
echo "  1 = Home   2 = Weather   3 = Maps   a = toggle auto-cycle"
echo "Ring: $work/simfb.ring"
echo "Log:  artifacts/fake-springboard-live.out"
echo "Press Ctrl-C to stop."
echo

wait "$viewer"
