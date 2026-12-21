#!/usr/bin/env bash
# Boot the live simulator userspace (launchd_sim + SpringBoard + backboardd)
# inside headless Chromium, through the HTTP 9p mount. This is the browser
# counterpart of scripts/run-live-node.sh.
#
#   SIMUWEB_RUNTIME_ROOT=<RuntimeRoot> bash scripts/run-browser-live.sh
#
# LIVE_SECS (default 300) is the guest-side timeout. The test also reports the
# /fs read/stat/list counters so the 9p cost is visible.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -z "${SIMUWEB_RUNTIME_ROOT:-}" ]; then
  echo "SIMUWEB_RUNTIME_ROOT must point at the iOS 27.2 RuntimeRoot" >&2
  exit 2
fi
port="${PORT:-5183}"
secs="${LIVE_SECS:-300}"
STATIC_ROOT=public PORT="$port" SIMUWEB_WORK_ROOT="${SIMUWEB_WORK_ROOT:-}" node scripts/browser-fs-server.mjs &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
sleep 1
LIVE_URL="http://127.0.0.1:${port}/unkernel-live.html?secs=${secs}&mem=${LIVE_MEM:-4096}&cpus=${LIVE_CPUS:-4}&hold=${LIVE_HOLD:-0}" \
LIVE_SECS="$secs" node test/browser-live.mjs
