#!/usr/bin/env bash
# Build the prebuilt React Native workspace app for this browser-native runner.
#
#   scripts/build-rn-app.sh [outdir]     (default: artifacts/prebuilt)
#
# The app is a Release iOS Simulator arm64 build with no embedded JS bundle:
# the page streams the live Metro bundle into guest /work/rn/index.bundle and
# the app's SceneDelegate reloads when /work/rn/reload.token changes.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
proj="$root/workspaces/ReactNativeDemo"
out="${1:-$root/artifacts/prebuilt}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
if [ ! -d "$proj/node_modules" ]; then
  echo "installing React Native dependencies (npm install)…"
  (cd "$proj" && npm install)
fi
if [ ! -d "$proj/ios/Pods" ] || [ ! -d "$proj/ios/ReactNativeDemo.xcworkspace" ]; then
  echo "installing iOS pods (pod install)…"
  (cd "$proj/ios" && pod install)
fi
derived="${SIMUWEB_RN_DERIVED:-/tmp/opencode/rn-build}"
echo "== xcodebuild ReactNativeDemo"
mkdir -p "$derived"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
fixobj="$derived/LiveTrapFix.o"
clang -target arm64-apple-ios15.1-simulator -isysroot "$sdk" -O2 \
  -c "$proj/ios/ReactNativeDemo/LiveTrapFix.c" -o "$fixobj"
fixesobj=""
if [ -f "$proj/ios/ReactNativeDemo/RnFixes.m" ]; then
  fixesobj="$derived/RnFixes.o"
  clang -target arm64-apple-ios15.1-simulator -isysroot "$sdk" -O2 -fobjc-arc \
    -c "$proj/ios/ReactNativeDemo/RnFixes.m" -o "$fixesobj"
fi
(cd "$proj" && xcodebuild -workspace ios/ReactNativeDemo.xcworkspace -scheme ReactNativeDemo \
  -configuration Release -sdk iphonesimulator -derivedDataPath "$derived" \
  ARCHS=arm64 ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO \
  OTHER_LDFLAGS="\$(inherited) $fixobj $fixesobj" build > "$derived/xcodebuild.log" 2>&1) \
  || { tail -40 "$derived/xcodebuild.log"; exit 1; }
app="$derived/Build/Products/Release-iphonesimulator/ReactNativeDemo.app"
[ -d "$app" ] || { echo "missing built app $app" >&2; exit 1; }
rm -rf "$out/ReactNativeDemo.app"
cp -R "$app" "$out/ReactNativeDemo.app"
echo "built $out/ReactNativeDemo.app ($(du -sh "$out/ReactNativeDemo.app" | awk '{print $1}'))"
