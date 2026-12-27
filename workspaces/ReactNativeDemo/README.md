# ReactNativeDemo — SimuWeb live workspace

This is the editable React Native workspace opened by the SimuWeb workspace
landing page (`http://127.0.0.1:5192/live.html`). The landing page opens an
in-browser Linux guest terminal with cwd `/workspace`, a writable 9p mount of
this directory. Edits made from the guest shell (and from any coding harness or
editor on the host) update these same source files.

- Edit `App.tsx` (or add modules under this directory) and save.
- `public/live-rn.mjs` and `public/live-rn-packager.mjs` in the SimuWeb repo
  build the bundle directly in the browser tab (Babel standalone + flow-parser
  over the workspace 9p FS, with an incremental per-file transform cache and
  Metro-compatible module resolution), poll this workspace for edits, and sync
  `/work/rn/index.bundle` + `/work/rn/reload.token` into the guest. No guest
  Node/Metro startup or host Metro process is involved.
- The prebuilt native shell in `ios/` loads that bundle from `/work/rn` and
  calls React Native's reload command when the token changes, so edits appear
  in the simulator without rebuilding the native app.

Native shell setup (one time):

```sh
npm install
(cd ios && pod install)
cd ../.. && scripts/build-rn-app.sh
```

`scripts/build-rn-app.sh` builds `ReactNativeDemo.app` for the iOS Simulator
(arm64, Release, no embedded bundle) into `artifacts/prebuilt/` (gitignored).
The native build is only needed when native code or dependencies change;
JavaScript edits reload live.

`node_modules/`, CocoaPods and build outputs are gitignored; the project
sources, lockfile, `SceneDelegate.swift`, app-local FJCVTZS emulation
(`LiveTrapFix.c`) and the Fabric rendering shim (`RnFixes.m`) are
versioned so the native shell can be regenerated from source.

`LiveTrapFix.c` handles Hermes's ARMv8.3 FJCVTZS instruction under the
simulator. `RnFixes.m` works around a CoreAnimation image-contents limit in
this runner (layers with CGImage contents >= 4 KiB freeze app frames): it
keeps Fabric's border/background rendering on native CoreAnimation layers and
shrinks any remaining large auxiliary border images below the limit. It also
strips iOS 26+ `UIScrollView` scroll-edge-effect backdrop overlay views, whose
`CABackdropLayer` layers freeze frame delivery for ScrollView screens.
