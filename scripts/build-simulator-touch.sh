#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$root/test/fixtures/simulator-touch"
app="${1:-$root/.simuweb-x86/SimuWebTouch.app}"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
flags=(-framework UIKit)
if [[ "${SIMUWEB_FRAME_PROBE:-0}" == 1 ]]; then
  flags+=(-DSIMUWEB_FRAME_PROBE -framework QuartzCore)
fi
mkdir -p "$app"
cp "$fixture/Info.plist" "$app/Info.plist"
xcrun --sdk iphonesimulator clang -target arm64-apple-ios17.0-simulator -isysroot "$sdk" \
  -Wall -Wextra -Werror -fobjc-arc "${flags[@]}" "$fixture/main.m" -o "$app/SimuWebTouch"
codesign -s - -f "$app"
printf '%s\n' "$app"
