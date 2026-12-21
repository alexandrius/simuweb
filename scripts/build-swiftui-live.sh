#!/usr/bin/env bash
# Build the real-SwiftUI offscreen renderer for the unkernel runtime.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$root/test/fixtures/swiftui-live"
app="${1:-$root/.simuweb-x86/SwiftUILive.app}"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"

mkdir -p "$app"
cp "$fixture/Info.plist" "$app/Info.plist"
xcrun --sdk iphonesimulator swiftc \
  -target arm64-apple-ios17.0-simulator \
  -sdk "$sdk" \
  -swift-version 5 \
  -parse-as-library \
  -O \
  -framework SwiftUI \
  -framework UIKit \
  -framework CoreGraphics \
  "$fixture/App.swift" \
  -o "$app/SwiftUILive"
codesign -s - -f "$app"
printf '%s\n' "$app"
