# SimuWeb

**A browser-native iOS Simulator lab and lean app runner.**

SimuWeb runs real Xcode-built **iOS Simulator** apps inside a browser tab. The guest is a Linux
kernel compiled to WebAssembly ([unkernel](https://github.com/pithings/unkernel)); inside it,
x86Sim/Darling runs Apple's iOS Simulator userspace, and a small host process (`SimuWebHost`)
replaces SpringBoard. The page draws the real SimFramebuffer ring and sends touches through the
simulator's HID socket.

No backend VM, no video streaming, and no HTML imitations of the apps: **UIKit Demo** and
**SwiftUI Demo** are real `.app` bundles built with `xcodebuild` for `arm64-apple-ios-simulator`.

> **Apple terms and what this repository does *not* contain**
>
> This repository contains **no Apple runtime, frameworks, dyld shared cache, simulator snapshots,
> cache disk images, firmware/IPSWs, device IPAs, or decryption tools**. Apple's Xcode and SDK
> licenses restrict use of the iOS Simulator runtime to Apple-branded hardware with Xcode; running
> it in Linux/WASM or publishing it may violate those terms. This repository ships only original
> project code, open-source unkernel assets, and patches. To run the live browser demo or build
> snapshots you must supply your own legally obtained Xcode / iOS Simulator runtime and comply with
> Apple's agreements. **Never commit or publish snapshot/cache images or extracted Apple runtime
> files.** Real iPhone IPAs are not supported (device binaries are a different platform, and App
> Store IPAs are encrypted/device-signed). SimuWeb is not affiliated with or endorsed by Apple;
> Apple, iOS, Xcode, and related names are trademarks of Apple Inc.

![SimuWeb workspace — browser-native iOS app runner](docs/screenshot.png)

*The default workspace landing page: an in-browser Linux guest terminal on the left and the browser-native simulator on the right. The HTML/CSS home screen launches real Xcode-built UIKit, SwiftUI and GPU demos plus the prebuilt React Native `RN Live` workspace app.*

## What runs today

### Browser-native lean app runner (current)

- `public/live.html` restores a warm snapshot in a worker thread (4 vCPUs, 4 GiB guest RAM, shared
  memory/WebGPU) and talks to the guest over HTTP 9p.
- **Workspace landing page (default `live.html`)**: in-browser Linux guest terminal on the left,
  simulator on the right. It starts a real `bash` PTY **inside the WASM Linux guest**, with
  `cwd=/workspace`, and leaves the simulator on the home screen; tap **RN Live** to deploy and
  launch the prebuilt React Native shell (`artifacts/prebuilt/ReactNativeDemo.app`). `/workspace`
  is a writable 9p mount of `workspaces/ReactNativeDemo/`: edits made in the guest shell (or by a
  coding harness/editor on
  the host) land in the same files. When JS/TS files change, the page sees the change through the
  workspace 9p FS and rebuilds the bundle **inside the browser tab** with Babel standalone +
  flow-parser (`public/live-rn-packager.mjs`); it updates `/work/rn/index.bundle` and
  `/work/rn/reload.token`, and the app's native `SceneDelegate` calls React Native's reload
  command. Neither a host nor a guest Node/Metro process is involved. Edits land on screen
  without rebuilding the native app and without leaving the tab. Add `?setup=0` (or
  `?workspace=0`) for the classic home-screen test layout instead.
- **Simulator keyboard**: click the simulator canvas to focus it (this also moves focus away from
  the workspace terminal on the left); type, Backspace/Delete, Return, arrow/Home/End keys and
  Cmd/Ctrl+A go to the app's first responder (`UITextField`/`UITextView`/UIKeyInput). Input is
  delivered through per-process simax sockets on the guest tmpfs `/run/user` (the x86sim `simax`
  shim is patched to avoid the 9p `/work` mount where Unix socket binds fail and to support
  backspace/submit/select-all/caret moves); clicking the terminal focuses it again. The HID
  keyboard service is not used because its key events are not delivered to apps on iOS 27.3.
- **Guest internet access**: the warm snapshot carries unkernel's `kwnet` device (`eth0`, DHCP
  `10.0.2.15`, DNS `10.0.2.3`). On restore, `public/live-runtime.mjs` attaches a browser Wisp
  backend with the snapshot's MAC and connects to the same-origin `/live/wisp` WebSocket
  (`scripts/live-wisp.mjs`, a small TCP/UDP proxy in the local server; override with comma-separated
  `?wisp=` URLs). Guest CLI tools (`curl`, the `node`/`npm`/`opencode` shims) and real simulator
  apps using `URLSession` can reach the internet through it. Darwin apps do not read the Linux
  guest's `/etc/resolv.conf`; `GUEST_INIT` starts a small Perl `mDNSResponder` stand-in
  (`scripts/live-guest/mdnsresponder.pl`, seeded into `/work`) on the simulator's
  `/root/.darling/var/run` and `/root/.darling/private/var/run` sockets, serving dnssd IPC lookups
  through the guest resolver. A snapshot without `devices.network` restores offline as before.
  Keep the server bound to `127.0.0.1` and add an egress policy before exposing the proxy on a
  network.
- Fake HTML home screen with real app tiles:
  - **UIKit Demo** (`com.apple.Batteries`) — tap counter, Push Page / Back navigation.
  - **SwiftUI Demo** (`com.apple.mobileslideshow`) — Increment counter, Open Detail page, Back.
  - **GPU Demo** — deploys the built-in `AnimationDemo.app` (CoreAnimation GPU stress with a
    Pause/Resume button) into a free runtime slot on first click, then launches it.
  - **Browser Demo** — deploys the built-in `BrowserDemo.app`, a small real UIKit URL/text browser
    (`samples/BrowserDemo`) that fetches `https://example.com` with `URLSession` from inside the
    simulator and shows the response, for testing guest internet access.
  - **Deploy App** — pick a local iOS Simulator `.app` folder; it is copied into the tab's
    writable `/work` overlay, its `Info.plist` is rewritten for a free runtime slot, bind-mounted
    over that slot, added as a home icon, and launched through the lean host.
  - **Terminal (xterm.js)** — two backing PTYs:
    - **Default workspace mode**: the terminal is a real Linux PTY inside the browser's WASM guest
      (`vm.spawn('/bin/bash', …)`, `cwd=/workspace`), not a local host shell. Output streams into
      xterm.js, input and resize events go back over vsock/kwtty, and `/workspace` writes go
      straight to `workspaces/ReactNativeDemo/` (writable HTTP-backed 9p mount) so the
      browser-side RN bundler picks them up immediately. **New shell** opens another terminal tab
      with its own in-guest shell; earlier shells stay alive in the tab strip.
    - **Classic `?setup=0` / `?workspace=0`**: the `Terminal` button opens a local host PTY at the
      repo root over a same-origin WebSocket. `simuweb build samples/AnimationDemo` runs
      `xcodebuild` for the iOS Simulator (`arm64`, `Release`), streams build output into the
      terminal, and automatically copies, deploys and launches the built `.app` in that tab.
      `simuweb run path/to/App.app` deploys an already-built bundle; raw `xcodebuild` is available
      too. Re-running an app reuses its runtime slot and home icon. This classic host shell runs
      with your macOS user privileges, so keep the server bound to `127.0.0.1` and do not expose
      the port.
- Instant Home overlay, fast resume of the current app, app switching, and a browser-drawn status
  bar over the app canvas plus an FPS badge (ring draw rate; shows `0.0` when idle/paused).
- Real touch input through `simhid`, real CoreAnimation frames through the `SFBR` frame ring.
- iOS 27.3 (24C64) runtime support and v22 compositor/runtime fixes:
  - **WebGPU GPU acceleration (`m2w`)**: simulator Metal calls go
    `metalhostd → m2w_server` (guest Linux process, VKMTL→m2w bridge) → `AF_VSOCK` port 1019 →
    the page thread's WebGPU device (`public/m2w/gpu.mjs`), with AIR shaders translated to WGSL by
    AirWgsl. The warm snapshot's GPU state is saved in a `.m2wgpu` sidecar and loaded into the new
    WebGPU device on restore. No native host helper or GPU service is involved. The older
    `mtlvk`/lavapipe CPU path and snapshot remain as a fallback.
  - **402×874 @1x display** (same 402×874 pt layout, 4× fewer pixels per composite).
  - **Streaming Metal buffer sync** in `metalhostd`/`vkmtl` (no per-frame malloc/realloc copies;
    fixes the ~10 MB-per-command-buffer memory growth that OOM'd the 4 GiB guest).
  - **Synced display surfaces** in `SimFramebuffer` (CoreAnimation's three rotating swapchain
    surfaces stay in sync; dirty rects are accumulated into the published ring frame), fixing
    disappearing text/buttons on partial updates.
  - **`fontservicesd` kept alive** in the snapshot so fonts resolve correctly after restore.
  - **In-process trap handling + shared-cache LDAPR patching**: kwemu traps on unsupported
    instructions (LDAPR, FP16, UDOT). Each trap used to cost four synchronous darlingserver RPCs,
    starving its single RPC thread during CoreAnimation/GPUCompiler loops. `port/mallocshim` now
    installs a direct Linux signal handler that converts the ucontext locally (no signal RPCs);
    shared-cache LDAPR instructions are patched in the local runtime cache and cache images by
    [`scripts/patch-cache-ldapr.py`](scripts/patch-cache-ldapr.py), with sites regenerated by
    [`scripts/gen-ldapr-sites.mjs`](scripts/gen-ldapr-sites.mjs); `fixldapr2` runs once instead of
    as a 200 ms scanner daemon. This lifted the GPU animation demo from ~5 fps to a steady
    ~29 fps.
  - **27.3 port fixes**: lazy `com.apple.MTLCompilerService` XPC spawns are exempt from the
    failfast probe; libsystem_malloc patches replace real implementations (not 4/8-byte public
    wrappers whose 16-byte trampolines clobbered `__malloc_zone_valloc` and crashed backboardd);
    `iosurfaced` no longer loops in `mach_msg(timeout=0)` on a no-senders notification;
    `loadspringboard` is a one-shot starter; mtlvk runs with `GALLIVM_PERF=nopt`.
    Patches: [`docs/patches/x86sim-iosurfaced-nosenders.patch`](docs/patches/x86sim-iosurfaced-nosenders.patch)
    and [`docs/patches/x86sim-start-mtlvk-gallivm-nopt.patch`](docs/patches/x86sim-start-mtlvk-gallivm-nopt.patch).
  - Patches: [`docs/patches/x86sim-metalhostd-stream-sync.patch`](docs/patches/x86sim-metalhostd-stream-sync.patch),
    [`docs/patches/x86sim-simfb-sync-surfaces.patch`](docs/patches/x86sim-simfb-sync-surfaces.patch)
    and [`docs/patches/x86sim-simax-keyboard.patch`](docs/patches/x86sim-simax-keyboard.patch);
    rebuild with `scripts/build-x86sim-host-shims.sh`.

### Legacy / experimental pages

- **QEMU Linux lab** (`index.html`, Vite app): QEMU `qemu-system-aarch64` compiled to WASM with
  threaded TCG in Web Workers, running a small aarch64 Linux guest with an interactive serial
  console in an iPhone-style shell.
- **iOS 26 QEMU experiment** (`public/ios/`): experimental boot of an iPhone firmware image you
  supply; very slow, not the lean app runner.
- **unkernel boot / Darling pages** (`public/unkernel-*.html`): earlier bring-up stages used to
  develop the current runner.
- **x86Sim checkpoint helper** (`scripts/verify-x86-sim.sh`): earlier QEMU/TCG checkpoint path.

Legacy QEMU/WASM assets (`public/qemu/`, `public/ios-qemu*/`) are **not committed**; they are
fetched or built locally.

## Quick start

Requirements: Node.js 20+, npm, and a Chromium-based browser with JSPI, WebGPU, WebAssembly
threads, and `SharedArrayBuffer` (Chrome/Edge 137+; Firefox 153+/Safari 27+ for unkernel's JSPI
path). Desktop is the primary target.

### Lean browser runner

The runner needs two local files that are **not in git**: a base/warm snapshot (`.snap`) and its
cache disk image (`.img`), built from your own Xcode / iOS Simulator runtime. It also needs the
iOS 27.3 Simulator runtime tree readable on the host (the guest mounts it as `/runtime` over 9p).

Extract a local copy of an installed runtime into `.simuweb-x86/iosruntime/` (gitignored) so no
disk image needs to stay mounted:

```sh
node scripts/extract-ios-runtime.mjs
```

The script copies the `iOS 27.3.simruntime` tree (about 18 GB) and writes a pinned inode/device
map next to it. The server automatically prefers `.simuweb-x86/iosruntime/...`, then an installed
CoreSimulator volume of the same build (24C64), then the cryptex mount, then
`/tmp/opencode/iosruntime/...`. Set `SIMUWEB_RUNTIME_INO_MAP` only when serving a snapshot built
against a different mount.

```sh
# Serve the page, snapshot and HTTP 9p endpoints on http://127.0.0.1:5192/live.html
LIVE_SNAPSHOT=/path/to/base.snap LIVE_CACHE_IMG=/path/to/cache.img \
  node scripts/live-browser-server.mjs
```

Defaults are the persistent local files under `.simuweb-x86/` (gitignored) if present:

- `.simuweb-x86/snapshots/warm-lean-snapshot-27.3-m2w.snap` +
  `.simuweb-x86/snapshots/cache-27.3-m2w.img` + `.m2wgpu` sidecar (WebGPU-accelerated default)
- `.simuweb-x86/snapshots/warm-lean-snapshot-27.3.snap` + `.simuweb-x86/snapshots/cache-27.3.img`
  (fallback snapshot using the older CPU `mtlvk`/lavapipe path)
- work tree `.simuweb-x86/work/`, extracted runtime `.simuweb-x86/iosruntime/`, Metal host
  `.simuweb-x86/metal-host/`

The server prefers the `-m2w` snapshot pair when all three files exist and otherwise falls back
to the older snapshot. `public/m2w/airwgsl_js.wasm` is a local, gitignored build artifact:
AirWgsl is AGPL-3.0-only, so its WASM binary is not committed; place a build at that path to use
the `m2w` path.

The server sends COOP/COEP/CORP headers and serves the snapshot/cache with HTTP Range support.
Open `http://127.0.0.1:5192/live.html` in a supported browser.

### React Native live workspace

The default landing page prepares the browser-built React Native bundle and watches
`workspaces/ReactNativeDemo/`; tap **RN Live** on the home screen to launch the app (it is not
auto-launched on page load). To regenerate the native shell from source (one-time setup; only
needed again when native dependencies change):

```sh
cd workspaces/ReactNativeDemo
npm install
(cd ios && pod install)
cd ../..
scripts/build-rn-app.sh          # -> artifacts/prebuilt/ReactNativeDemo.app (gitignored)
```

The RN bundle is built **inside each browser tab** (`public/live-rn.mjs` +
`public/live-rn-packager.mjs`); the local server never spawns Metro/`hermesc`, Node, or a file
watcher. The packager loads `@babel/standalone` and `flow-parser` (both root devDependencies,
served from `/live/vendor/`) and reads the workspace + `node_modules` through `workspaceFs`. It
applies the same module resolution rules as Metro for iOS (platform extensions, package exports,
`react-native`/`browser`/`main` fields), strips Flow/TypeScript, transforms JSX and CommonJS
imports, runs a small `codegenNativeComponent` static-view-config pass, and emits a self-contained
production JS bundle that Hermes evaluates as source (no HBC step). Transform results are cached
per file, so after editing `App.tsx` a reload re-transforms only the changed module, re-emits the
cached graph (about 30 ms of page work), writes `/work/rn/index.bundle`, and bumps
`/work/rn/reload.token`; the native `SceneDelegate` calls React Native's reload command when the
token changes. The page polls the editable workspace through `workspaceFs` and invalidates changed
paths before rebuilding. No guest Node download or guest Metro startup is needed; a fresh tab
reaches the RN app in about 15 s even with the full snapshot restore. `node_modules/` is still
installed on the host as the workspace's JS dependency tree mirrored over 9p. The ~14 MB Release
prebuilt app lives under gitignored `artifacts/prebuilt/`; the workspace sources, Podfile.lock,
`SceneDelegate.swift`, app-local FJCVTZS shim (`LiveTrapFix.c`) and Fabric rendering shim
(`RnFixes.m`) are versioned so it can be rebuilt. `RnFixes.m` keeps rounded borders on native
CoreAnimation layers, shrinks auxiliary border images below the simulator's CGImage-contents
limit, and strips iOS 26+ `UIScrollView` scroll-edge-effect backdrop overlays whose
`CABackdropLayer` layers freeze app frame delivery in this simulator.

### Build the sample apps

```sh
scripts/build-demo-apps.sh artifacts/demo-apps
```

Builds `UIKitDemo.app`, `SwiftUIDemo.app`, `AnimationDemo.app`, `Playground.app`, and `BrowserDemo.app` as thin arm64 simulator binaries
(`ARCHS=arm64 ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO`) plus the slot `Info.plist` files.
Prebuilt copies of the sample apps are in `artifacts/demo-apps/`; their sources are in `samples/`.

### Build a warm snapshot

Snapshot creation needs a base snapshot (cold-booted lean host, booted with `LIVE_NET=1` when
guest networking is wanted) and your own iOS Simulator runtime. `scripts/run-live-node.mjs`
automatically re-attaches the direct network backend when restoring a base that saved kwnet, so
the warm snapshot keeps the `kwnet` device. The full process, traps, and verification are in
[`docs/HANDOVER_BROWSER_NATIVE.md`](docs/HANDOVER_BROWSER_NATIVE.md).

```sh
# after building the sample apps and a local 27.3-base snapshot/cache:
node scripts/create-lean-snapshot.mjs
```

The script preloads the two sample apps through the host control socket, goes Home, cleans up
services, waits for the compositor to be idle, and saves a new snapshot pair. **Do not commit the
resulting snapshot/cache or runtime files.**

### Legacy QEMU Linux lab

```sh
npm install
npm run fetch:qemu   # downloads public/qemu/*, verifies SHA-256 (~80 MB, one time)
npm run dev          # http://localhost:5173
```

`vercel.json`, `public/_headers`, and `coi-serviceworker.js` provide the cross-origin isolation
headers needed by `SharedArrayBuffer`.

## Architecture

```
Browser tab (public/live.html)
├─ HTML fake home screen, launch overlay, status-bar overlay
├─ unkernel WorkerKernel (WASM Linux, 4 vCPUs, 4 GiB, shared transport)
│  └─ x86Sim + Darling userland + iOS 27.3 Simulator runtime
│     ├─ launchd_sim, backboardd, runningboardd, lsd, …
│     ├─ SimuWebHost (lean SpringBoard job: scenes, status bar, control socket)
│     └─ real UIKit/SwiftUI .app bundles (preloaded in the snapshot)
├─ /fs/* + /live/snapshot + /live/cache.img + /live/m2wgpu ← live-browser-server.mjs
├─ WebGPU executor (public/m2w/gpu.mjs) ← AF_VSOCK 1019 ← m2w_server ← metalhostd
│  └─ AirWgsl AIR→WGSL + saved GPU state sidecar; WebGPU device in this page
├─ SimFramebuffer (SFBR ring) ← metalhostd → vkmtl → m2w_server → WebGPU
└─ touch/pointer → simhid.sock
```

- **Lean host**: `scripts/lean-homescreen.m` (built by `scripts/build-lean-host.sh`) is based on
  attrapp's `homescreen.m`. It runs as the `SimuWebHost` SpringBoard job and exposes
  `/work/device-a64/data/tmp/simuweb-home.sock` for `state`, `launch`, `goHome`, `picture`, etc.
- **Display**: the 402×874 @1x frame ring is read from guest RAM through page tables
  (`public/live.html` / `public/live-runtime.mjs`); no screenshots or streaming server are involved.
- **Metal**: simulator Metal calls go to `metalhostd` → `vkmtl` → `m2w_server` → `AF_VSOCK` 1019 →
  the browser page's WebGPU device (`public/m2w/gpu.mjs`), which replays batches, reads back
  surfaces/buffers, and restores the snapshot's GPU objects from the `.m2wgpu` sidecar. The guest
  `m2w_server` reconnects on `SIGUSR1` after snapshot restore. The older
  `metalhostd → mtlvk → Mesa lavapipe` CPU path remains available through the fallback snapshot.
- **Snapshots**: `scripts/create-lean-snapshot.mjs` preloads `com.apple.Batteries` and
  `com.apple.mobileslideshow` into a warm snapshot (and saves the `m2w` GPU sidecar when built with
  `LIVE_M2W=1`). Two apps max in the 4 GiB guest.
- **App deployment**: `scripts/live-browser-server.mjs` serves `/live/builtin-apps`,
  `/live/builtin-app-file` and `POST /live/slot-plist` (macOS `plutil` rewrites the app's
  `Info.plist` bundle id/executable/display name for a target slot). `public/live.html` copies the
  chosen bundle into its in-memory `/work/deploy/...` overlay, bind-mounts it over a free runtime
  slot (`MobileSafari`, `Preferences`, `Shortcuts`, `Files`, `Reminders`) inside launchd_sim's
  mount namespace, adds a home icon, and launches it. Built-in `AnimationDemo.app` (`GPU Demo`) is
  the default deployable app; arbitrary local `.app` folders can be picked via **Deploy App**.
- **Guest internet (kwnet + Wisp)**: the warm snapshot is built with unkernel
  `net: { kind: 'net', backend: { kind: 'direct' } }` and saves `devices.network.mac`
  (`52:54:00:12:34:56`). In the browser, `public/live-runtime.mjs` detects that header and restores
  the same device with a `wisp` backend pointing at `ws(s)://<page host>/live/wisp` (or `?wisp=`
  override); the worker's Wisp client tunnels guest TCP/UDP connections over that WebSocket.
  `scripts/live-wisp.mjs` implements the small Wisp-over-WebSocket proxy on the local Node server
  with a same-origin check, TCP/UDP streams and backpressure. `scripts/run-live-node.mjs` enables
  the direct backend for cold boots with `LIVE_NET=1` and automatically re-attaches it when
  restoring a net snapshot (the base/warm snapshot pipeline carries it through). Snapshots made
  without `LIVE_NET=1` keep restoring offline.
- **Guest DNS for Darwin apps**: `scripts/live-guest/mdnsresponder.pl` is a minimal
  `mDNSResponder` dnssd IPC v1 server (GetAddrInfo/QueryRecord/GetProperty/GetPID/Cancel) that
  resolves names through the Linux guest's `getent` (and therefore kwnet/Wisp) and replies with
  A/AAAA records, reading `SCM_RIGHTS` error-socket fds with `recvmsg`. `GUEST_INIT` starts it on
  both `/root/.darling/var/run/mDNSResponder` and
  `/root/.darling/private/var/run/mDNSResponder`; `libsystem_dnssd` in the simulator namespace
  talks to those sockets, so `URLSession`/CFNetwork host lookups work in real apps.
- **Simulator keyboard (simax first-responder socket)**: `GUEST_INIT` creates `/run/user/0` and
  `/run/user/501` on guest tmpfs; the patched x86Sim `simax` dylib in every newly launched app
  listens at `/run/user/<uid>/x86sim-ax-<udid>-<pid>.sock` (the patch leaves the 9p `/work` ring
  directory for tmpfs `/run/user` where `AF_UNIX` bind works, chmods the socket, and extends
  `type` with `backspace`/`forwardDelete`/`selectall`/`move` and delegate-aware `submit`).
  `public/live.html` runs a guest Perl daemon (`PERL_SIMAX`) fed by browser keydown events and
  forwards `{"op":"type", ...}` JSON to the front app's socket. Clicking the canvas focuses it
  (`tabindex=0`), blurring the xterm terminal; keydowns targeting `#terminal-panel` or other
  editable page elements still go to the terminal. This avoids the iOS 27.3 HID keyboard service,
  whose events never reach app first responders here.
- **Preinstalled guest tools**: `GUEST_INIT` extracts `scripts/live-guest/nano.tar.gz` (seeded to
  `/work`) into the guest rootfs, so `nano` 8.4 with its nanorc/syntax files is available in the
  workspace terminal immediately on every tab.
- **Persistent guest home/tools**: the local server exposes `.simuweb-x86/persist`
  (`SIMUWEB_PERSIST_ROOT`) as the writable `persist` `/fs/*` root; `public/live-runtime.mjs` mounts
  it at `/persist`, and `GUEST_INIT` seeds then bind-mounts `/home/user`, `/usr/local`,
  `/root/.local`, and `/root/.codex` over it. `~/.npmrc` sets npm's global prefix to
  `/home/user/.local` (already on `PATH`), so `npm install -g @openai/codex` (or any CLI/tool
  installed into `~/.local/bin`, `/usr/local/bin`, `/root/.local/bin`, etc.) survives closing and
  reopening the tab, a fresh browser, or a server restart. Files are written through to the local
  host persist tree immediately. `~/.codex` itself is mounted from a 2 GiB sparse ext4 loop image
  (`scripts/persist-ext4.img.gz` → `.simuweb-x86/persist/.state/codex-home.img`, `losetup
  --direct-io=on` + `mount -o sync`) because SQLite WAL fails on the 9p host-bridge filesystem;
  Codex's SQLite databases, config, auth, and sessions persist there across tab close/reopen.
  Reset by deleting `.simuweb-x86/persist/`; `?persist=0` disables the mount. System package
  installs outside these paths (e.g. apt into `/usr/bin` and `/var/lib/dpkg`) still live in the
  snapshot overlay and are not persisted.
- **In-browser workspace terminal**: in default workspace mode `public/live.html` spawns
  `/bin/bash -i` as a PTY in the WASM Linux guest (`vm.spawn`, `cwd=/workspace`, user `user`) and
  connects xterm.js output/input/resize directly to that `PtySession`; no host shell or WebSocket
  is involved. `/workspace` is a writable 9p mount (`makeWorkspaceFs` in `public/live-fs.mjs`)
  whose reads and mutations go through the local server's `/fs/*` GET/POST endpoints rooted at
  `workspaces/ReactNativeDemo/` (`scripts/browser-fs-core.mjs`), mounted by
  `public/live-runtime.mjs`. Guest writes reach the host workspace immediately; `public/live-rn.mjs`
  polls this tree through the 9p FS, invalidates changed paths, asks the in-tab browser packager
  to rebuild only the changed module(s), and syncs the bundle/token for React Native live reload.
- **Host terminal + xcodebuild bridge (classic `?setup=0` mode)**: `scripts/live-host-bridge.mjs`
  handles the same-origin WebSocket `/live/terminal` and relays it through `scripts/pty-relay.py`
  to a local login shell (`cwd` = repo root; `scripts/bin` is on `PATH`). The server also holds a per-tab SSE
  stream (`/live/run-events`) and endpoints used by `scripts/bin/simuweb`:
  `POST /live/run-app`, `/live/host-app-manifest` and `/live/host-app-file`. `simuweb build`
  invokes `xcodebuild -sdk iphonesimulator -derivedDataPath <temp>` and registers the resulting
  `.app`; the tab receives the run event, fetches the bundle over HTTP and deploys it through the
  normal slot pipeline above. xterm.js assets are served from `node_modules` at
  `/live/vendor/{xterm.js,xterm.css,addon-fit.js}` (run `npm install`). This bridge is local
  build-tool plumbing only and does not participate in guest GPU acceleration.

## Verification

With the local 27.3 snapshot pair served on port 5192:

```sh
node test/lean-app-runner.mjs
```

This drives a real headless Chromium tab: restore snapshot → launch UIKit Demo → tap/push/back →
Home → resume → switch to SwiftUI Demo → Increment → Open Detail → Back → Home, asserting on
canvas pixels and frame progress.

Latest local iOS 27.3 (24C64) result with the WebGPU `m2w` snapshot (snapshots are not in git):

- Restore ~1.9 s; page live ~3.3 s.
- UIKit launch ~1.4 s; Tap +1 ~1.0 s; Push ~1.1 s; return to app 204 ms.
- SwiftUI switch ~1.4 s; Increment frame ~0.41 s; Open Detail ~0.39 s.
- After the full flow: ~1.9 GiB guest RAM used / ~2.0 GiB available; the warm snapshot is
  2,701,745,040 bytes (41,221 chunks) with a 6,008,009-byte `.m2wgpu` sidecar; the restored
  `m2w` report has 0 dropped draws/dispatches/batches and 0 refusals/pipeline errors.

React Native live workspace check (`node test/lean-rn-live.mjs`):

- Default `/live.html` opens with the in-browser Linux guest xterm terminal left of the simulator
  stage and the prebuilt RN app on the right. The test verifies the terminal is the guest
  Linux shell (`uname -s` → `Linux`, `id -un` → `user`, `cwd` → `/workspace`), that **New shell**
  opens a separate terminal tab/session without killing the first shell, and that switching tabs
  returns to the original interactive shell.
- Clicking the simulator canvas moves keyboard focus off the guest terminal onto the canvas
  (`document.activeElement.id === 'screen'`).
- Editing `App.tsx` from the in-guest terminal (as a harness would) changes the host workspace
  file, updates the page's workspace fingerprint, the in-tab browser bundler rebuilds the bundle
  incrementally, the native reload watcher fires, and the simulator repaints with the edited UI.
- A ScrollView regression reload verifies a `ScrollView` screen paints instead of freezing on the
  iOS 26 scroll-edge-effect backdrop layers.

Guest internet / Browser Demo check (`node test/lean-network-browser.mjs`):

- Verifies the restored snapshot has the `kwnet` MAC, guest `eth0` gets `10.0.2.15` with the
  `10.0.2.2` default route, and guest `curl https://example.com/` returns HTTP 200 through
  `/live/wisp`.
- Clicks the **Browser Demo** home tile, launches the Xcode-built `BrowserDemo.app` in the
  simulator, and waits for its `URLSession` fetch to log `BROWSER_DEMO ok … status=200` with
  example.com HTML from inside the guest.
- Clicks the URL field, types `?kbd=1x` with the browser keyboard, presses Backspace and Return,
  and verifies the edited URL loads (`BROWSER_DEMO ok url=https://example.com/?kbd=1 status=200`).

Classic in-page host terminal / xcodebuild check (`node test/lean-terminal-build.mjs`, `?setup=0`):

- Opens the xterm.js **Terminal**, verifies it is a real local shell in the repo root with
  `simuweb` and `xcodebuild` on `PATH`.
- Runs `simuweb build samples/Playground`: `xcodebuild` succeeds in the terminal, the built `.app`
  is automatically deployed into the `MobileSafari` slot and launched; `simuweb run` of the local
  `Playground.app` kills and relaunches it in the same slot without duplicating the home icon.

In-page app deployment / GPU animation check (`node test/lean-animation-deploy.mjs`):

- **GPU Demo** tile deploys built-in `AnimationDemo.app` into the MobileSafari slot and launches
  it cold in ~8–11 s; once its first-frame pipelines compile, the animation runs at a steady
  ~29 fps in headless Chrome (28.6 fps measured over 8.1 s, 19 draws / 63 commands per frame,
  ~2.55 ms host WebGPU work per batch), with `m2w` batches/frames advancing and 0 dropped
  draws/batches.
- The app's **Pause Animation** button freezes frames and m2w batches completely; **Resume
  Animation** restarts them.
- **Deploy App** with a local `Playground.app` folder deploys it into the next free slot
  (`Preferences.app`), adds a `Playground` home icon, and launches it cold in ~7–12 s.

See [`docs/HANDOVER_BROWSER_NATIVE.md`](docs/HANDOVER_BROWSER_NATIVE.md) for architecture and
snapshot-building details, and [`docs/HANDOVER_DEMO_APPS.md`](docs/HANDOVER_DEMO_APPS.md) for the
earlier v22 compositor/perf notes.

## Repository layout

```
public/              live runner (live.html, live-*.mjs), unkernel open-source assets,
                     legacy unkernel/QEMU pages
samples/             Xcode projects: UIKitDemo, SwiftUIDemo, AnimationDemo, Playground, BrowserDemo
workspaces/          editable app workspaces mounted at /workspace in the in-browser guest terminal (ReactNativeDemo)
scripts/             lean host, demo app build, snapshot pipeline, live server, x86sim patches
docs/                architecture, handovers, roadmap, patches/ (x86sim shim patches)
test/                Playwright tests and fixtures
experiments/         research notes and logs from earlier bring-up experiments
artifacts/demo-apps/ prebuilt sample .app bundles (built from samples/)
```

Not committed (see `.gitignore`): `.simuweb-x86/` (local VM images/runtime/caches),
`port/` (emsdk/QEMU toolchains), `node_modules/`, `public/qemu/`, `public/ios-qemu*/`,
`public/simulator-x86-qemu/`, `public/m2w/airwgsl_js.wasm`, `artifacts/*` except
`artifacts/demo-apps/` (so the prebuilt React Native app stays local in `artifacts/prebuilt/`),
workspace `node_modules/`/`Pods`/build outputs, and all snapshots, cache images, ring captures and
test screenshots. The live 27.3 snapshot/cache and Apple runtime live only under
`.simuweb-x86/` (or `/tmp/opencode/` if you choose) on the development machine.

## Assets, licenses, and provenance

- **unkernel** (`public/unkernel/`): MIT-licensed Linux-in-WASM kernel and Debian `.erofs` image
  from [pithings/unkernel](https://github.com/pithings/unkernel), with local patches and
  `live-worker.js` generated by `scripts/build-live-worker.mjs`.
- **QEMU** (legacy lab, not committed): GPL-2.0; fetched from `ktock/qemu-wasm-demo` or built with
  `scripts/build-qemu-wasm.sh`.
- **Darling / x86Sim**: third-party compatibility layers under their own licenses; only our patch
  files and build scripts are included here, not Apple's runtime.
- **AirWgsl** (`public/m2w/airwgsl_js.wasm`, not committed): AGPL-3.0-only; provide/build the
  WASM locally under its license terms. The `m2w` host executor and snapshot sidecar format in
  `public/m2w/` are our code.
- **attrapp**: the lean host is derived from attrapp's `homescreen.m`; see the original project
  and license.
- **Apple**: no Apple code or runtime is included. Apple's Xcode/iOS SDK terms apply to any
  runtime you supply; do not redistribute snapshots or extracted runtime components.

## Limitations

- Real device IPAs cannot run: only `arm64-apple-ios-simulator` apps are supported.
- Metal runs on the page's WebGPU device through `m2w` (with an older `mtlvk`/lavapipe CPU
  fallback); first frames can still be slow while AirWgsl/WebGPU compiles pipelines.
- 4 GiB guest RAM is a hard WASM32 ceiling; two preloaded apps is the practical budget.
- The live runner needs a user-supplied snapshot pair (plus the `.m2wgpu` sidecar for `m2w`);
  none is committed.
- The legacy iOS 26 QEMU experiment is very slow and requires firmware/NAND images you supply.

## Documentation

- [`docs/HANDOVER_BROWSER_NATIVE.md`](docs/HANDOVER_BROWSER_NATIVE.md) — current browser-native
  lean app runner, v22 fixes, snapshot pipeline, traps, evidence.
- [`docs/HANDOVER_DEMO_APPS.md`](docs/HANDOVER_DEMO_APPS.md) — Xcode sample apps and slots.
- [`docs/SIMULATOR.md`](docs/SIMULATOR.md), [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
  [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md), [`docs/IOS_ROADMAP.md`](docs/IOS_ROADMAP.md) —
  earlier QEMU/unkernel architecture and deployment notes.
- [`docs/patches/`](docs/patches/) — x86sim host shim patches.
