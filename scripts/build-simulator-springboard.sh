#!/usr/bin/env bash
# Build the standalone fake-SpringBoard shell (SimuWebShell).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$root/test/fixtures/simulator-springboard"
app="${1:-$root/.simuweb-x86/FakeSpringBoard.app}"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"

mkdir -p "$app"
cp "$fixture/Info.plist" "$app/Info.plist"
xcrun --sdk iphonesimulator clang -target arm64-apple-ios17.0-simulator -isysroot "$sdk" \
  -Wall -Wextra -Werror -fobjc-arc \
  -framework UIKit -framework QuartzCore -framework CoreGraphics \
  "$fixture/main.m" -o "$app/SimuWebShell"
codesign -s - -f "$app"
printf '%s\n' "$app"
