#!/usr/bin/env bash
# Verify the live SpringBoard present: a numbered `simfb: frame` line in the
# harness log and an SFBR ring with a nonzero sequence number.
#
#   scripts/verify-live-frame.sh artifacts/live-first-frame-1200.log \
#       /tmp/opencode/simuweb-fresh.21586/simfb.ring artifacts/springboard.png
set -euo pipefail
log=${1:?usage: verify-live-frame.sh <log> [ring] [png]}
ring=${2:-}
png=${3:-}
frame=$(grep -aE '^simfb: frame [1-9][0-9]* [0-9]+x[0-9]+ \(display [0-9]+\)' "$log" | tail -1 || true)
if [ -z "$frame" ]; then
  echo "FAIL no numbered simfb: frame in $log" >&2
  exit 1
fi
if [ -n "$ring" ]; then
  [ -s "$ring" ] || { echo "FAIL missing ring $ring" >&2; exit 1; }
  magic=$(head -c 4 "$ring")
  [ "$magic" = "SFBR" ] || { echo "FAIL ring magic '$magic' (want SFBR)" >&2; exit 1; }
  seq=$(python3 - "$ring" <<'PY'
import struct, sys
with open(sys.argv[1], 'rb') as f:
    h = f.read(40)
print(struct.unpack_from('<Q', h, 32)[0])
PY
)
  [ "$seq" -gt 0 ] || { echo "FAIL ring seq=$seq" >&2; exit 1; }
  echo "PASS $frame ring_seq=$seq"
  if [ -n "$png" ]; then
    python3 scripts/simfb-ring-to-png.py "$ring" "$png"
    echo "WROTE $png"
  fi
else
  echo "PASS $frame"
fi
