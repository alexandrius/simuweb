#!/usr/bin/env bash
# Resume the prepared iOS 27.2 simulator checkpoint in Chromium, then tap the
# UIKit fixture. This is the x86Sim path: a real iOS Simulator in the browser
# via QEMU/WASM, independent of the unkernel/SpringBoard bring-up.
set -euo pipefail
cd "$(dirname "$0")/.."
disk=${1:-.simuweb-x86/ios-simulator-27.2-multicore.qcow2}
snapshot=${SIMUWEB_X86_SNAPSHOT:-simuweb-multicore}
port=${SIMUWEB_X86_PORT:-5174}
log=${SIMUWEB_X86_LOG:-artifacts/x86-sim-test.log}
shot=${SIMUWEB_X86_SCREENSHOT:-artifacts/x86-sim-working.png}
[ -f "$disk" ] || { echo "missing $disk" >&2; exit 2; }
node_modules/.bin/vite --host 127.0.0.1 --port "$port" > artifacts/vite-x86.log 2>&1 &
vite=$!
trap 'kill $vite 2>/dev/null || true' EXIT
for _ in $(seq 1 100); do
  if node -e "fetch('http://127.0.0.1:$port/simulator/host.html').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then break; fi
  sleep 0.2
done
SIMUWEB_LAB_URL="http://127.0.0.1:$port" \
SIMUWEB_X86_SNAPSHOT="$snapshot" \
SIMUWEB_X86_LOG="$log" \
SIMUWEB_X86_SCREENSHOT="$shot" \
  node test/simulator-x86.mjs "$disk" --snapshot --touch --ethernet ${SIMUWEB_X86_PACED:+--paced}
