#!/usr/bin/env bash
set -euo pipefail
if [ -z "${SIMUWEB_RUNTIME_ROOT:-}" ]; then
  echo "SIMUWEB_RUNTIME_ROOT must point at the iOS 27.2 RuntimeRoot" >&2
  exit 2
fi
port="${PORT:-5174}"
npx vite --port "$port" --strictPort --host 127.0.0.1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
sleep 3
UI_URL="http://127.0.0.1:${port}/?view=browser" node test/browser-ui.mjs
