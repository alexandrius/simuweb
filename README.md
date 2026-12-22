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

![SimuWeb desktop — browser-native iOS app runner](docs/screenshot.png)

*The live page on desktop: the fake HTML home screen launches real Xcode-built UIKit and SwiftUI simulator apps.*

## What runs today

### Browser-native lean app runner (current)

- `public/live.html` restores a warm snapshot in a worker thread (4 vCPUs, 4 GiB guest RAM, shared
  memory/WebGPU) and talks to the guest over HTTP 9p.
- Fake HTML home screen with two real app icons:
  - **UIKit Demo** (`com.apple.Batteries`) — tap counter, Push Page / Back navigation.
  - **SwiftUI Demo** (`com.apple.mobileslideshow`) — Increment counter, Open Detail page, Back.
- Instant Home overlay, fast resume of the current app, app switching, and a browser-drawn status
  bar over the app canvas.
- Real touch input through `simhid`, real CoreAnimation frames through the `SFBR` frame ring.
- iOS 27.3 (24C64) runtime support and v22 compositor/runtime fixes:
  - **402×874 @1x display** (same 402×874 pt layout, 4× fewer pixels per composite).
  - **Streaming Metal buffer sync** in `metalhostd`/`vkmtl` (no per-frame malloc/realloc copies;
    fixes the ~10 MB-per-command-buffer memory growth that OOM'd the 4 GiB guest).
  - **Synced display surfaces** in `SimFramebuffer` (CoreAnimation's three rotating swapchain
    surfaces stay in sync; dirty rects are accumulated into the published ring frame), fixing
    disappearing text/buttons on partial updates.
  - **`fontservicesd` kept alive** in the snapshot so fonts resolve correctly after restore.
  - **27.3 port fixes**: lazy `com.apple.MTLCompilerService` XPC spawns are exempt from the
    failfast probe; libsystem_malloc patches replace real implementations (not 4/8-byte public
    wrappers whose 16-byte trampolines clobbered `__malloc_zone_valloc` and crashed backboardd);
    `iosurfaced` no longer loops in `mach_msg(timeout=0)` on a no-senders notification;
    `loadspringboard` is a one-shot starter; mtlvk runs with `GALLIVM_PERF=nopt`.
    Patches: [`docs/patches/x86sim-iosurfaced-nosenders.patch`](docs/patches/x86sim-iosurfaced-nosenders.patch)
    and [`docs/patches/x86sim-start-mtlvk-gallivm-nopt.patch`](docs/patches/x86sim-start-mtlvk-gallivm-nopt.patch).
  - Patches: [`docs/patches/x86sim-metalhostd-stream-sync.patch`](docs/patches/x86sim-metalhostd-stream-sync.patch)
    and [`docs/patches/x86sim-simfb-sync-surfaces.patch`](docs/patches/x86sim-simfb-sync-surfaces.patch);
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

- `.simuweb-x86/snapshots/warm-lean-snapshot-27.3.snap` + `.simuweb-x86/snapshots/cache-27.3.img`
- work tree `.simuweb-x86/work/`, extracted runtime `.simuweb-x86/iosruntime/`, Metal host
  `.simuweb-x86/metal-host/`

The server sends COOP/COEP/CORP headers and serves the snapshot/cache with HTTP Range support.
Open `http://127.0.0.1:5192/live.html` in a supported browser.

### Build the sample apps

```sh
scripts/build-demo-apps.sh artifacts/demo-apps
```

Builds `UIKitDemo.app`, `SwiftUIDemo.app`, and `Playground.app` as thin arm64 simulator binaries
(`ARCHS=arm64 ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO`) plus the slot `Info.plist` files.
Prebuilt copies of the sample apps are in `artifacts/demo-apps/`; their sources are in `samples/`.

### Build a warm snapshot

Snapshot creation needs a base snapshot (cold-booted lean host) and your own iOS Simulator runtime.
The full process, traps, and verification are in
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
├─ /fs/* + /live/snapshot + /live/cache.img  ← scripts/live-browser-server.mjs (HTTP Range + 9p)
├─ SimFramebuffer (SFBR ring) ← metalhostd → vkmtl → mtlvk → Mesa lavapipe (CPU Metal/Vulkan)
└─ touch/pointer → simhid.sock
```

- **Lean host**: `scripts/lean-homescreen.m` (built by `scripts/build-lean-host.sh`) is based on
  attrapp's `homescreen.m`. It runs as the `SimuWebHost` SpringBoard job and exposes
  `/work/device-a64/data/tmp/simuweb-home.sock` for `state`, `launch`, `goHome`, `picture`, etc.
- **Display**: the 402×874 @1x frame ring is read from guest RAM through page tables
  (`public/live.html` / `public/live-runtime.mjs`); no screenshots or streaming server are involved.
- **Metal**: simulator Metal calls go to `metalhostd` → `vkmtl` → `mtlvk` → Mesa lavapipe (CPU
  software rendering; no hardware GPU acceleration).
- **Snapshots**: `scripts/create-lean-snapshot.mjs` preloads `com.apple.Batteries` and
  `com.apple.mobileslideshow` into a warm snapshot. Two apps max in the 4 GiB guest.

## Verification

With the local 27.3 snapshot pair served on port 5192:

```sh
node test/lean-app-runner.mjs
```

This drives a real headless Chromium tab: restore snapshot → launch UIKit Demo → tap/push/back →
Home → resume → switch to SwiftUI Demo → Increment → Open Detail → Back → Home, asserting on
canvas pixels and frame progress.

Latest local iOS 27.3 (24C64) result (snapshots are not in git):

- Restore ~2.5 s; page live ~3.8 s.
- UIKit launch ~2.4 s; Tap +1 ~1.2 s; Push ~2.5 s; return to app 203 ms.
- SwiftUI switch ~3.4 s; Increment frame ~0.71 s; Open Detail ~0.99 s.
- After the full flow: ~2.0 GiB guest RAM used / ~2.0 GiB available; the warm snapshot is
  3,069,034,060 bytes (46,825 chunks) and its display ring has live frames from both apps.

See [`docs/HANDOVER_BROWSER_NATIVE.md`](docs/HANDOVER_BROWSER_NATIVE.md) for architecture and
snapshot-building details, and [`docs/HANDOVER_DEMO_APPS.md`](docs/HANDOVER_DEMO_APPS.md) for the
earlier v22 compositor/perf notes.

## Repository layout

```
public/              live runner (live.html, live-*.mjs), unkernel open-source assets,
                     legacy unkernel/QEMU pages
samples/             Xcode projects: UIKitDemo, SwiftUIDemo, Playground
scripts/             lean host, demo app build, snapshot pipeline, live server, x86sim patches
docs/                architecture, handovers, roadmap, patches/ (x86sim shim patches)
test/                Playwright tests and fixtures
experiments/         research notes and logs from earlier bring-up experiments
artifacts/demo-apps/ prebuilt sample .app bundles (built from samples/)
```

Not committed (see `.gitignore`): `.simuweb-x86/` (local VM images/runtime/caches),
`port/` (emsdk/QEMU toolchains), `node_modules/`, `public/qemu/`, `public/ios-qemu*/`,
`public/simulator-x86-qemu/`, `artifacts/*` except `artifacts/demo-apps/`, and all snapshots,
cache images, ring captures and test screenshots. The live 27.3 snapshot/cache and Apple runtime
live only under `.simuweb-x86/` (or `/tmp/opencode/` if you choose) on the development machine.

## Assets, licenses, and provenance

- **unkernel** (`public/unkernel/`): MIT-licensed Linux-in-WASM kernel and Debian `.erofs` image
  from [pithings/unkernel](https://github.com/pithings/unkernel), with local patches and
  `live-worker.js` generated by `scripts/build-live-worker.mjs`.
- **QEMU** (legacy lab, not committed): GPL-2.0; fetched from `ktock/qemu-wasm-demo` or built with
  `scripts/build-qemu-wasm.sh`.
- **Darling / x86Sim**: third-party compatibility layers under their own licenses; only our patch
  files and build scripts are included here, not Apple's runtime.
- **attrapp**: the lean host is derived from attrapp's `homescreen.m`; see the original project
  and license.
- **Apple**: no Apple code or runtime is included. Apple's Xcode/iOS SDK terms apply to any
  runtime you supply; do not redistribute snapshots or extracted runtime components.

## Limitations

- Real device IPAs cannot run: only `arm64-apple-ios-simulator` apps are supported.
- Metal is software-rendered through lavapipe; expect CPU cost and occasional slow first frames.
- 4 GiB guest RAM is a hard WASM32 ceiling; two preloaded apps is the practical budget.
- The live runner needs a user-supplied snapshot pair; none is committed.
- The legacy iOS 26 QEMU experiment is very slow and requires firmware/NAND images you supply.

## Documentation

- [`docs/HANDOVER_BROWSER_NATIVE.md`](docs/HANDOVER_BROWSER_NATIVE.md) — current browser-native
  lean app runner, v22 fixes, snapshot pipeline, traps, evidence.
- [`docs/HANDOVER_DEMO_APPS.md`](docs/HANDOVER_DEMO_APPS.md) — Xcode sample apps and slots.
- [`docs/SIMULATOR.md`](docs/SIMULATOR.md), [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
  [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md), [`docs/IOS_ROADMAP.md`](docs/IOS_ROADMAP.md) —
  earlier QEMU/unkernel architecture and deployment notes.
- [`docs/patches/`](docs/patches/) — x86sim host shim patches.
