#!/usr/bin/env bash
# Build the two simulator-injected dylibs and (optionally) deploy them into a
# live WORK tree. Usage:
#   scripts/build-live-dylibs.sh [--deploy [WORK_DIR]]
# Sources: scripts/springboard-appshim.m  -> WORK/appshim.dylib
#          scripts/springboard-swprobe.m  -> WORK/swprobe24.dylib
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
deploy=0
work="${LIVE_WORK:-/tmp/opencode/simuweb-full.71}"
if [[ "${1:-}" == "--deploy" ]]; then
  deploy=1
  if [[ -n "${2:-}" ]]; then work="$2"; fi
fi
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
outdir="${LIVE_BUILD_DIR:-/tmp/opencode/live-build}"
mkdir -p "$outdir"
flags=(-target arm64-apple-ios17.0-simulator -isysroot "$sdk" -Os -fobjc-arc -dynamiclib -Wl,-undefined,dynamic_lookup -framework UIKit -framework Foundation -framework QuartzCore -framework CoreGraphics -framework IOSurface -framework ImageIO)
xcrun --sdk iphonesimulator clang "${flags[@]}" "$root/scripts/springboard-appshim.m" -o "$outdir/appshim.dylib"
xcrun --sdk iphonesimulator clang "${flags[@]}" -D_XOPEN_SOURCE=700 "$root/scripts/springboard-swprobe.m" -o "$outdir/swprobe24.dylib"
echo "built $outdir/appshim.dylib ($(stat -f %z "$outdir/appshim.dylib") bytes)"
echo "built $outdir/swprobe24.dylib ($(stat -f %z "$outdir/swprobe24.dylib") bytes)"
if [[ "$deploy" == 1 ]]; then
  cp "$outdir/appshim.dylib" "$work/appshim.next.dylib" && mv -f "$work/appshim.next.dylib" "$work/appshim.dylib"
  cp "$outdir/swprobe24.dylib" "$work/swprobe24.next.dylib" && mv -f "$work/swprobe24.next.dylib" "$work/swprobe24.dylib"
  echo "deployed to $work"
fi
