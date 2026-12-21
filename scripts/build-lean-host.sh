#!/usr/bin/env bash
# Build the lean homescreen host (attrapp device/homescreen.m + SimuWeb launch/goHome control)
# into WORK/leanhost with SpringBoard's embedded Info.plist and entitlements.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="${1:-${LIVE_WORK:-/tmp/opencode/simuweb-smp4}}"
src="${2:-$root/scripts/lean-homescreen.m}"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
plist="${LEAN_HOST_INFO_PLIST:-$root/scripts/lean-host-Info.plist}"
ent="${LEAN_HOST_ENTITLEMENTS:-$root/scripts/lean-host-entitlements.plist}"
if [ ! -f "$plist" ] || [ ! -f "$ent" ]; then
  echo "missing embedded Info.plist/entitlements ($plist / $ent); run attrapp's empty_device.build_shell once" >&2
  exit 2
fi
xcrun --sdk iphonesimulator clang -target arm64-apple-ios17.0-simulator -isysroot "$sdk" \
  -fobjc-arc -O1 -framework UIKit -framework Foundation -framework CoreGraphics -framework QuartzCore \
  -framework IOSurface -framework CoreImage \
  -Wl,-sectcreate,__TEXT,__entitlements,"$ent" -Wl,-sectcreate,__TEXT,__info_plist,"$plist" \
  "$src" -o "$work/leanhost"
echo "built $work/leanhost ($(stat -f %z "$work/leanhost") bytes)"
