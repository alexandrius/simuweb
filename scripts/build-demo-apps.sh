#!/usr/bin/env bash
# Build the Xcode sample apps (samples/*.xcodeproj) for the iOS Simulator with
# xcodebuild and write the slot Info.plists used by the lean host snapshot.
#
#   scripts/build-demo-apps.sh [outdir]     (default: artifacts/demo-apps)
#
# Output:
#   <outdir>/UIKitDemo.app      -> Batteries slot    (com.apple.Batteries)
#   <outdir>/SwiftUIDemo.app    -> Photos slot       (com.apple.mobileslideshow)
#   <outdir>/AnimationDemo.app  -> MobileSafari slot (com.apple.mobilesafari)
#   <outdir>/Playground.app     -> optional extra sample
#   <outdir>/BrowserDemo.app    -> simple HTTP browser / network test sample
#   <outdir>/slot-Batteries.plist, slot-Photos.plist, slot-MobileSafari.plist
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="${1:-$root/artifacts/demo-apps}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
build="$out/.build"
mkdir -p "$build"

build_app() {
  local name="$1"
  local proj="$root/samples/$name/$name.xcodeproj"
  local app="$out/$name.app"
  echo "== xcodebuild $name"
  xcodebuild -project "$proj" -target "$name" -sdk iphonesimulator -configuration Release \
    CONFIGURATION_BUILD_DIR="$build/$name" ARCHS=arm64 ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO build > "$build/$name.log" 2>&1 \
    || { tail -30 "$build/$name.log"; exit 1; }
  rm -rf "$app"; mkdir -p "$app"
  cp -R "$build/$name/$name.app/." "$app/"
  rm -rf "$root/samples/$name/build"
  codesign -s - -f "$app" >/dev/null 2>&1 || true
  echo "built $app ($(stat -f%z "$app/$name") bytes)"
}

build_app UIKitDemo
build_app SwiftUIDemo
build_app AnimationDemo
build_app Playground
build_app BrowserDemo

python3 - "$out" <<'PY'
import plistlib, pathlib, sys
out = pathlib.Path(sys.argv[1])

def slot(execname, bundle_id, display, scene_manifest):
    return {
        'CFBundleDevelopmentRegion': 'en',
        'CFBundleDisplayName': display,
        'CFBundleExecutable': execname,
        'CFBundleIdentifier': bundle_id,
        'CFBundleInfoDictionaryVersion': '6.0',
        'CFBundleName': display,
        'CFBundlePackageType': 'APPL',
        'CFBundleShortVersionString': '1.0',
        'CFBundleSupportedPlatforms': ['iPhoneSimulator'],
        'CFBundleVersion': '1',
        'MinimumOSVersion': '17.0',
        'UIApplicationSceneManifest': scene_manifest,
        'UIDeviceFamily': [1],
        'UILaunchScreen': {},
        'UISupportedInterfaceOrientations': ['UIInterfaceOrientationPortrait'],
    }

uikit_scene = {
    'UIApplicationSupportsMultipleScenes': False,
    'UISceneConfigurations': {
        'UIWindowSceneSessionRoleApplication': [{
            'UISceneConfigurationName': 'Default Configuration',
            'UISceneDelegateClassName': 'UIKitDemo.SceneDelegate',
            'UISceneClassName': 'UIWindowScene',
        }],
    },
}
swiftui_scene = {'UIApplicationSupportsMultipleScenes': False}
animation_scene = {
    'UIApplicationSupportsMultipleScenes': False,
    'UISceneConfigurations': {
        'UIWindowSceneSessionRoleApplication': [{
            'UISceneConfigurationName': 'Default Configuration',
            'UISceneDelegateClassName': 'AnimationDemo.SceneDelegate',
            'UISceneClassName': 'UIWindowScene',
        }],
    },
}
slots = {
    'slot-Batteries.plist': slot('Batteries', 'com.apple.Batteries', 'UIKit Demo', uikit_scene),
    'slot-Photos.plist': slot('Photos', 'com.apple.mobileslideshow', 'SwiftUI Demo', swiftui_scene),
    'slot-MobileSafari.plist': slot('MobileSafari', 'com.apple.mobilesafari', 'GPU Demo', animation_scene),
}
for name, d in slots.items():
    (out / name).write_bytes(plistlib.dumps(d, fmt=plistlib.FMT_XML))
    print('wrote', out / name)
PY
