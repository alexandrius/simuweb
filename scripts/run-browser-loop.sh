#!/usr/bin/env bash
set -euo pipefail
if [ -z "${SIMUWEB_RUNTIME_ROOT:-}" ]; then
  echo "SIMUWEB_RUNTIME_ROOT must point at the iOS 27.2 RuntimeRoot" >&2
  exit 2
fi
port="${PORT:-5180}"
STATIC_ROOT=public node scripts/browser-fs-server.mjs &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
sleep 1
LOOP_URL="http://127.0.0.1:${port}/unkernel-loop.html" node test/browser-unkernel-loop.mjs
