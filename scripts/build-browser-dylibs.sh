#!/usr/bin/env bash
# Build the browser-native live variants of the injected dylibs:
#   WORK/appshim-live.dylib      appshim with CALayer capture compiled out
#                                (browser draws the real SimFramebuffer ring)
#   WORK/swprobe24-live.dylib    swprobe that injects appshim-live.dylib
# Usage: scripts/build-browser-dylibs.sh [WORK_DIR]
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="${1:-${LIVE_WORK:-/tmp/opencode/simuweb-smp4}}"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
outdir="${LIVE_BUILD_DIR:-/tmp/opencode/live-build}"
mkdir -p "$outdir"
flags=(-target arm64-apple-ios17.0-simulator -isysroot "$sdk" -Os -fobjc-arc -dynamiclib -Wl,-undefined,dynamic_lookup -framework UIKit -framework Foundation -framework QuartzCore -framework CoreGraphics -framework IOSurface -framework ImageIO)
xcrun --sdk iphonesimulator clang "${flags[@]}" -DSIMUWEB_NO_CAPTURE=1 "$root/scripts/springboard-appshim.m" -o "$outdir/appshim-live.dylib"
xcrun --sdk iphonesimulator clang "${flags[@]}" -D_XOPEN_SOURCE=700 -DSIMUWEB_APPSHIM_DYLIB='"/Volumes/SystemRoot/work/appshim-live.dylib"' "$root/scripts/springboard-swprobe.m" -o "$outdir/swprobe24-live.dylib"
echo "built $outdir/appshim-live.dylib ($(stat -f %z "$outdir/appshim-live.dylib") bytes)"
echo "built $outdir/swprobe24-live.dylib ($(stat -f %z "$outdir/swprobe24-live.dylib") bytes)"
cp "$outdir/appshim-live.dylib" "$work/appshim-live.next.dylib" && mv -f "$work/appshim-live.next.dylib" "$work/appshim-live.dylib"
cp "$outdir/swprobe24-live.dylib" "$work/swprobe24-live.next.dylib" && mv -f "$work/swprobe24-live.next.dylib" "$work/swprobe24-live.dylib"
# stderr-log.dylib (pre-existing shim) dlopens WORK/appshim.dylib into Preferences
# when it launches, so the browser-native no-capture variant must also be
# deployed under that name (keep the original capture build as a backup).
if [ -f "$work/appshim.dylib" ] && [ ! -f "$work/appshim-v194.dylib" ]; then
  cp "$work/appshim.dylib" "$work/appshim-v194.dylib"
fi
cp "$outdir/appshim-live.dylib" "$work/appshim.next.dylib" && mv -f "$work/appshim.next.dylib" "$work/appshim.dylib"
echo "deployed to $work (appshim-live.dylib + appshim.dylib + swprobe24-live.dylib)"
