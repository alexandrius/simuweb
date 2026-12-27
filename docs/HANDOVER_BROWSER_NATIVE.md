# Browser-native lean iOS app runner (updated 2026-12-25)

Each browser tab restores the warm **lean-host** snapshot in its own
`WorkerKernel` (4 vCPUs, 4 GiB, shared transport, HTTP-backed `/work` +
`/runtime` 9p mounts, plus a writable `/workspace` mount in workspace mode) and
draws the **real SimFramebuffer ring** from guest RAM.
No server VM, no controller and no screenshot pipeline are involved in the
normal path.

The guest does not run SpringBoard. A single small process (`SimuWebHost`,
built from attrapp's `homescreen.m`) is the SpringBoard job: it owns the
display, draws the status bar, creates FrontBoard scenes for real `.app`
bundles and hosts them in the display root view. The home screen is rendered by
the browser as HTML/CSS (`public/live.html`); its icons launch real Xcode-built
sample apps through the host's control socket.

## Run

```sh
# Serve the prepared snapshot pair on http://127.0.0.1:5192/live.html
node scripts/live-browser-server.mjs

# Verify the prepared image with Playwright
node test/lean-app-runner.mjs
```

To build a separate snapshot from the base guest, choose separate output files
and point the browser server at both:

```sh
# Build the Xcode sample apps and their slot Info.plists
scripts/build-demo-apps.sh artifacts/demo-apps

OUT_SNAPSHOT=/tmp/simuweb-dev.snap OUT_CACHE=/tmp/simuweb-dev.img \
  node scripts/create-lean-snapshot.mjs

LIVE_SNAPSHOT=/tmp/simuweb-dev.snap LIVE_CACHE_IMG=/tmp/simuweb-dev.img \
  PORT=5194 node scripts/live-browser-server.mjs
```

Environment overrides: `LIVE_SNAPSHOT`, `LIVE_CACHE_IMG`, `LIVE_WORK`,
`SIMUWEB_RUNTIME_ROOT`, `PORT` (server); `LIVE_URL`, `OUT_DIR` (test);
`LIVE_DEMO_SRC`, `PRELOAD_APPS`, `PRELOAD_HOME`, `LIVE_NET` (snapshot creation;
`LIVE_NET=1` cold-boots with unkernel `kwnet`, and restoring a net snapshot re-enables it
automatically).
`UIKIT_BINARY=artifacts/demo-apps/UIKitDemo.app/UIKitDemo` installs the newly
built UIKit demo into the current guest for a single test run. The test tab uses
its own writable filesystem overlay; this path exercises a cold UIKit launch.

## iOS 27.3 (24C64) migration notes

The current snapshots are built against the locally extracted iOS 27.3 (24C64) runtime
(`node scripts/extract-ios-runtime.mjs` → `.simuweb-x86/iosruntime/...`) and live under
`.simuweb-x86/snapshots/` (gitignored). The default server/work/runtime/Metal paths are
repo-local; `LIVE_SNAPSHOT` / `LIVE_CACHE_IMG` / `SIMUWEB_RUNTIME_ROOT` still override them.

27.3-specific fixes carried in the local `port/` tooling (gitignored, rebuilt into the workdir):

- **Lazy `MTLCompilerService` XPC**: `SIMUWEB_XPC_FAILFAST` must exempt
  `com.apple.MTLCompilerService`; otherwise launchd never spawns it and backboardd aborts with
  “Metal failed to specialize fragment function”.
- **libsystem_malloc patch safety**: 27.3 moved the public malloc entry points next to the real
  implementations. `patch_abs` writes a 16-byte trampoline, so patching the 4/8-byte wrappers
  clobbered `__malloc_zone_valloc`/`__realloc` and crashed backboardd in
  `malloc_type_aligned_alloc`. Patch the real `__free`, `__realloc`, `__malloc_zone_*` bodies
  instead (the tiny public wrappers tail-branch to them).
- **`iosurfaced` no-senders handling**: handle one `MACH_NOTIFY_NO_SENDERS` message per
  dispatch-source event; looping with `mach_msg(timeout=0)` parked the main queue and hung
  `IOSurface.Remote` callers (including `FBSceneSnapshot`/`picture`).
- **`loadspringboard` one-shot**: exit after loading/starting SpringBoard once; remove
  `StartInterval`. Repeated `launchctl start` ticks coincided with backboardd restarts and left
  the new backboardd unable to present app frames.
- **`GALLIVM_PERF=nopt`** in `gpu/a64/start-mtlvk` keeps first-frame pipeline compile practical
  on llvmpipe.
- **Base snapshots must be saved with a live ring and a stable backboardd.** The base watcher
  checks `simfb.ring` has `seq > 0` and the same backboardd PID has been alive for 20 s before
  probing/cleanup/snapshot; create-lean then keeps `mtlvk.log` and waits for the last
  `mtlvk hang:` CB to complete before saving.
- **LDAPR/shared-cache trap storms and in-process traps.** kwemu does not implement ARMv8.3
  LDAPR or some FP16/UDOT instructions. Every trap previously went through
  `libsystem_kernel`'s Linux `_sigexc_handler` and four darlingserver RPCs (`sigprocess`,
  `interrupt_enter`, `interrupt_exit`, `thread_self_trap`); hot loops in `GPUCompiler`'s
  `libLLVM.dylib` (LDAPR) and the dyld simulator shared cache (79,589 LDAPR sites in 27.3) pinned
  darlingserver's single RPC thread and capped the GPU animation demo at ~5 fps.
  - `scripts/gen-ldapr-sites.mjs` scans Mach-O instruction sections and shared-cache images from
    the runtime/work tree and generates `scripts/live-guest/ldapr-sites.txt` (124,820 lines;
    includes the shared-cache files previously missing).
  - `scripts/patch-cache-ldapr.py` rewrites LDAPR→LDAR in the runtime
    `dyld_sim_shared_cache_arm64*` files and in ext4 cache images through `debugfs` extent maps
    (no mounting). Run `--state`/`--apply` before rebuilding snapshots; the local runtime and
    cache images are already patched.
  - `port/mallocshim/mallocshim.c` installs raw `rt_sigaction` handlers for Linux
    SIGILL/SIGTRAP/SIGBUS/SIGSEGV (`raw_trap_handler`), converts the Linux ucontext to Darwin's
    mcontext, runs the existing local `crash_handler`, and writes the state back. Emulated
    instructions complete in-process with zero darlingserver signal RPCs; unhandled faults
    restore the previous handler so fatal crashes still record the real core.
  - **FJCVTZS emulation (app-local for the React Native app)**: Hermes executes ARMv8.3
    `fjcvtzs` (JavaScript ToInt32); kwemu traps it SIGILL. The prebuilt React Native shell
    installs a raw Linux SIGILL handler in `workspaces/ReactNativeDemo/ios/ReactNativeDemo/LiveTrapFix.c`
    (compiled/linked by `scripts/build-rn-app.sh`) that decodes `(insn & 0xfffffc00) == 0x1e7e0000`,
    wraps finite values modulo 2^32, maps NaN/Inf to 0, and sets NZCV=0:Z:0:0 (Z only when the
    conversion is exact and in range), matching Apple hardware; other signals chain to
    mallocshim's handler. Validated against native `fjcvtzs` over 200k random doubles.
    `port/mallocshim` and the current warm snapshot's shim are unchanged; any mallocshim change
    still requires rebuilding both base and warm snapshots (existing snapshot processes lazy-fault
    old shim pages from `/work/mallocshim.dylib`; overwriting the file under a live snapshot
    causes SIGSEGV). The locally prepared warm snapshot remains paired with the old
    139,624-byte `.simuweb-x86/work/mallocshim.dylib`; the `27.3-m2w-base` snapshot was removed
    during a failed rebuild and is not needed for the current warm snapshot.
  - `fixldapr2` is now one-shot (cold setup and warm restore); the 200 ms `/proc` scanner daemon
    was removed to save CPU/heat.
  These changes took the CoreAnimation GPU demo from ~5 fps to a steady ~29 fps with no
  signal-storm RPCs.

## WebGPU acceleration (`m2w`)

The browser-native runner uses unkernel's `metal2webgpu` (`m2w`) stack instead of the guest CPU
`mtlvk`/lavapipe path. There is no native host helper or GPU service: the WebGPU device lives in
the browser page.

```
app / backboardd → metalhostd (guest) → vkmtl AF_UNIX socket /dev/shm/mtlvk.sock
  → m2w_server (Linux guest process, VKMTL→m2w bridge, fixed 128 MiB arena)
  → AF_VSOCK port 1019 → page-thread WebGPU executor (public/m2w/gpu.mjs)
      → AirWgsl (AIR→WGSL wasm) + WebGPU commands / readbacks
```

- `m2w_server` (`$WORK/m2w/m2w_server`, built from `m2w_server.c` + `m2w_linux.c`) allocates the
  fixed 128 MiB arena, pins it, and exports its page-frame numbers over `AF_VSOCK` at
  registration. The browser/Deno listener maps those pages through the guest RAM
  `SharedArrayBuffer` (inline kernel mode; `public/unkernel/_chunks/node.mjs` includes the memory
  buffer in the `started` message and `core.mjs` stores it on `WorkerKernel`).
- `public/m2w/gpu.mjs` replays the guest's batches on WebGPU, translates AIR with AirWgsl, and
  writes GPU readbacks straight into guest arena pages before advancing the arena header's
  `done_seq`.
- GPU state save/load (`public/m2w/gpustate.mjs`, `statefile.mjs`): a snapshot's host GPU object
  graph and texture blobs are saved in `<snapshot>.m2wgpu`. On restore the sidecar is loaded into
  a fresh WebGPU device before the guest reconnects; saved features must be a subset of the new
  host's features (limits are ignored because pipeline variants are rebuilt for the current host,
  which is important for Chrome/Dawn's lower limits than Deno/wgpu). The browser listener is in
  `public/live-m2w.mjs`; `scripts/live-browser-server.mjs` serves `/live/m2wgpu`.
- After snapshot restore the guest `m2w_server`'s old vsock link is dead. The page (and Deno host)
  sends `pkill -USR1 -x m2w_server`; `m2w_server` reconnects/re-registers via `xm2v_device_reconnect`,
  resends pending batches, and `wait_seq` detects a dead vsock link as a fallback.
- Cold-boot base build: `.simuweb-x86/run-base-m2w.sh` + `.simuweb-x86/watch-base-m2w.mjs`
  (`LIVE_M2W=1 LIVE_NET=1`, base outputs `warm-lean-snapshot-27.3-m2w-base.snap` + cache +
  `.m2wgpu`; seed/copy the base cache image before booting). Warm preload:
  `LIVE_M2W=1 node scripts/create-lean-snapshot.mjs` with
  `LIVE_SNAPSHOT=...-m2w-base.snap` / `LIVE_CACHE_IMG=...` and `OUT_SNAPSHOT=...-m2w.snap` /
  `OUT_CACHE=...`; it waits on `m2w-host.status` instead of `mtlvk` hang lines and auto-detects
  the base snapshot's network device to restore/keep kwnet.
- `public/m2w/airwgsl_js.wasm` is a **local, gitignored** asset: AirWgsl is AGPL-3.0-only, so its
  WASM binary is not committed. It carries local patches for iOS 27 simulator AIR metadata
  (`generated(__air_placeholder__)` linkage markers and `air.workaround.*` module flags such as
  `air.workaround.sampler_state_variable_length_encoding`). Build/provide it locally to run the
  `m2w` path.
- `scripts/live-browser-server.mjs` prefers the `warm-lean-snapshot-27.3-m2w.snap` + cache +
  sidecar when present and falls back to the older `warm-lean-snapshot-27.3.snap` (CPU `mtlvk`)
  when the `m2w` files are absent.
- Known caveat: in the Deno/wgpu snapshot build, first-frame pipeline compilation can take
  longer than `m2w_server`'s 60 s `wait_seq` timeout; the batch still finishes and renders
  (`droppedDraws: 0`), but the sidecar retains a `GPU batch ... timed out` note (current warm
  snapshot: batches 1959 and 2084 from preload/build). Chrome restores do not recompile those
  frames and are unaffected.

## Snapshots

| snapshot | what it is |
|---|---|
| `.simuweb-x86/snapshots/warm-lean-snapshot-27.3-base.snap` + `cache-27.3-base.img` | Clean cold-boot 402x874 @1x lean-host base for iOS 27.3 (24C64), live display ring, stable backboardd; input for `create-lean-snapshot.mjs` (CPU `mtlvk` fallback). |
| `.simuweb-x86/snapshots/warm-lean-snapshot-27.3-m2w-base.snap` + `cache-27.3-m2w-base.img` + `.m2wgpu` | WebGPU (`m2w`) cold-boot base (2,519,562,109 bytes; sidecar 4,515,950 bytes): 402x874 @1x, `m2w_server` connected over AF_VSOCK, 0 dropped draws/dispatches/batches; input for the m2w warm snapshot. **Currently absent locally** (removed by a failed rebuild with a modified mallocshim; logs remain); regenerate with `.simuweb-x86/run-base-m2w.sh` before rebuilding warm snapshots. |
| `.simuweb-x86/snapshots/warm-lean-snapshot-27.3-m2w.snap` + `cache-27.3-m2w.img` + `.m2wgpu` | **Current default**: WebGPU `m2w` warm snapshot rebuilt with unkernel `kwnet` (MAC `52:54:00:12:34:56`) for guest/simulator internet via `/live/wisp`, both Xcode sample apps preloaded/painted. |
| `.simuweb-x86/snapshots/warm-lean-snapshot-27.3.snap` + `cache-27.3.img` | Previous default/fallback (3,069,034,060 bytes, 46,825 chunks): CPU `mtlvk`/lavapipe path, both Xcode sample apps preloaded and painted. |
| `/tmp/opencode/warm-lean-snapshot-smp4v22.snap` + `cache-smp4v22.img` | Previous 27.2 (24B8117) warm runner snapshot; kept as fallback only when present. |
| `/tmp/opencode/warm-lean-snapshot-smp4v22-base.snap` + `cache-smp4v22-base.img` | Previous 27.2 base snapshot. |
| `/tmp/opencode/warm-lean-snapshot-smp4v19/20/21` | Older 27.2 snapshot generations (fallback/history). |
| `/tmp/opencode/warm-lean-snapshot-smp4v18.snap` | failed early attempt (saved before the display ring was live; do not use). |
| `/tmp/opencode/warm-lean-snapshot-smp4v17.snap` | older SpringBoard-based lean snapshot (no host control socket; do not use). |

`cache-smp4v20.img` is cloned from `cache-smp4v19.img` with copy-on-write
(`cp -c`) and written by the snapshot save.

Local snapshot pairing: the current `warm-lean-snapshot-27.3-m2w.snap` is paired with the old
139,624-byte `.simuweb-x86/work/mallocshim.dylib`. Keep that work shim in place while using the
warm snapshot; the FJCVTZS handler lives in the React Native app (`LiveTrapFix.c`) rather than in
the base mallocshim. Rebuilding base/warm snapshots with a different mallocshim is pending.

## Lean host (`SimuWebHost`)

- Source: `scripts/lean-homescreen.m` (attrapp `device/homescreen.m` + local
  changes), built by `scripts/build-lean-host.sh` into
  `$WORK/leanhost` (~304 KB) with embedded clean `scripts/lean-host-Info.plist`
  and `scripts/lean-host-entitlements.plist`.
- It runs as the SpringBoard launchd job from cold boot:
  `ProgramArguments = /System/Library/CoreServices/SpringBoard.app/SimuWebHost`.
  The SpringBoard.app directory is a tmpfs mount containing `SimuWebHost` and
  the clean Info.plist (`CFBundleExecutable=SimuWebHost`, no
  `FBDisplayManagerTransformer`).
- `-[BKSSystemShellService waitForDataMigration]` is forced to `NO` (same hook
  as `port/simshel/simshel.c`); otherwise `FBSystemShellInitialize` blocks on
  DataMigration.
- App holders are added directly to `_display.rootViewController.view` (not
  nested inside the hosted `_window` CALayerHost) and flushed. The host runs
  with `HOMESCREEN_ONE_APP=1` (one front app; launching another backgrounds
  the previous one).
- Control socket: `/Volumes/SystemRoot/work/device-a64/data/tmp/simuweb-home.sock`
  (host path `/tmp/opencode/simuweb-smp4/device-a64/data/tmp/simuweb-home.sock`).
  Line-delimited JSON requests, one JSON answer per connection:
  - `{"ask":"state"}` → `{home, apps:[{bundle,pid,front,presented,active,layers}], front}`
  - `{"ask":"launch"|"open","bundle":"com.apple.mobileslideshow"}` → launches a
    cold process via `RBSProcessIdentity` / `FBMutableProcessExecutionContext` /
    `FBProcessManager`, or brings an existing background process's scene forward
    (`{"pid":N,"resumed":true}`)
  - `{"ask":"goHome"|"background"}` → backgrounds the front app, keeps its scene
    for fast resume
  - `{"ask":"picture","pid":N,"path":"/Volumes/SystemRoot/work/x.png"}` → FBScene
    snapshot (clean, bypasses the display compositor)
  - plus the original attrapp requests (`apps`, `front`, `stream`, `appearance`,
    `url`, `screen`, `home`, …).
- App launch env is the host env minus `XPC_SERVICE_NAME`, `XPC_FLAGS`,
  `CA_ASSERT_MAIN_THREAD_TRANSACTIONS`, `OS_ACTIVITY_MODE`, `HOMESCREEN_CONTROL`,
  `HOMESCREEN_ONE_APP`, `HOMESCREEN_PAGE`, plus
  `SIMUWEB_NSXPC_NIL=com.apple.iconservices`. App stdout/stderr go to
  `/work/appout.log` / `/work/apperr.log`.

### Cold boot requirements (base snapshots)

The lean host must be the SpringBoard job from the **first** boot of the
snapshot. Killing/restarting SpringBoard inside a restored snapshot leaves
backboardd bound to the old SpringBoard scene (stale home screen, app frames
never appear).

- **v19 base**: cold boot used `/tmp/opencode/run-smp4v19.sh` +
  `/tmp/opencode/run-smp4v19-watch.mjs` (patched `sb-snap.sh` with early tmpfs
  SpringBoard.app + clean Info.plist + leanhost, then probe/cleanup/CONT and
  snapshot save).
- **v22 base**: `/tmp/opencode/run-smp4v22.sh` +
  `/tmp/opencode/run-smp4v22-watch.mjs`, with the 1x display env in
  `device-a64/data/var/run/launchd_bootstrap.plist`
  (`SIMULATOR_MAINSCREEN_WIDTH=402`, `HEIGHT=874`, `SCALE=1.0`; same 402x874 pt
  logical layout as v21, 4x fewer pixels per composite).
  - `LaunchDaemons/com.simuweb.loadspringboard.plist` has `RunAtLoad=true` and
    `StartInterval=20`: slow cold boots can take longer than the loader's 20 s
    display-ready wait, so the one-shot loader is retried every 20 s instead of
    dying before `display-ready`.
  - `x86sim-payload/host/metalhostd/arm64/metalhostd` is the streaming-sync
    build (`docs/patches/x86sim-metalhostd-stream-sync.patch`); rebuild both
    patched shims with `scripts/build-x86sim-host-shims.sh`.
  - `x86sim-payload/host/simfb/arm64/SimFramebuffer.framework/SimFramebuffer` is
    the synced-surface/accumulating build
    (`docs/patches/x86sim-simfb-sync-surfaces.patch`).
  - `gpu/a64/start-mtlvk` keeps mtlvk's default `MTLVK_VRAM_MIN_PIXELS`
    (1,000,000). Do **not** lower it to 300,000 to VRAM-proxy the 1x screen:
    that path made app frames hang (a 31-pass launch CB took ~168 s and
    subsequent luma compute frames stalled for minutes).
  - The watch probe only checks `ctl state` (does not launch an app), waits for
    the compositor to be quiet, then cleanup/CONT and saves `v22-base`.
    The base snapshot is taken at the home screen with no app-launch CB in
    flight.
  - Originals of all modified workdir files are in
    `/tmp/opencode/backup-lean/v22/`.

## Xcode sample apps (`samples/`)

Real Xcode projects built with `xcodebuild` (iOS Simulator SDK, Release,
`ARCHS=arm64 ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO`):

| project | app | runtime slot | bundle id | home icon |
|---|---|---|---|---|
| `samples/UIKitDemo` | UIKit Demo (Swift UIKit, programmatic `SceneDelegate`, tap counter, Push Page) | `Batteries.app` (bound at runtime) | `com.apple.Batteries` | UIKit Demo |
| `samples/SwiftUIDemo` | SwiftUI Demo (counter, Increment, Open Detail) | `Photos.app` (bound in v19 mount table) | `com.apple.mobileslideshow` | SwiftUI Demo |
| `samples/AnimationDemo` | GPU Demo (UIKit, CoreAnimation orbits/pulse + Pause/Resume button) | `MobileSafari.app` (runtime deploy default slot) | `com.apple.mobilesafari` | GPU Demo |
| `samples/Playground` | Playground (SwiftUI cards/toggle/tiles; optional extra sample) | unused (can be deployed into a free slot) | — | not preloaded |
| `samples/BrowserDemo` | Browser Demo (UIKit URL field/Go + URLSession text browser; tests simulator internet) | deployable slot (MobileSafari by default) | rewritten per slot | Browser Demo |

`scripts/build-demo-apps.sh` writes `UIKitDemo.app`, `SwiftUIDemo.app`,
`AnimationDemo.app`, `Playground.app` and the slot Info.plists
`slot-Batteries.plist`, `slot-Photos.plist`, `slot-MobileSafari.plist` (now
`GPU Demo` / `AnimationDemo.SceneDelegate`) into the output directory.
`create-lean-snapshot.mjs` copies the binaries into the work tree's
`demo-apps/` and binds the slot Info.plists over the runtime app Info.plists in
launchd_sim's mount namespace before preloading. `AnimationDemo.app` is not
preloaded: the browser **GPU Demo** tile deploys it at runtime from
`artifacts/demo-apps/`.

- The UIKit app's Info.plist needs an explicit
  `UIApplicationSceneManifest → UISceneConfigurations` entry with
  `UISceneDelegateClassName = UIKitDemo.SceneDelegate` (the Xcode target module
  name) and `UISceneClassName = UIWindowScene`.
- SwiftUI apps only need `UIApplicationSceneManifest = {UIApplicationSupportsMultipleScenes: false}`.
- The runtime `Maps.app` slot is **unused**: launching `com.apple.Maps` through
  the control socket creates an invalid process (`app<com.apple.Maps>:<invalid>`)
  and then crashes the host in `didRemoveProcess:`. The old preloaded Maps
  process in v19 runs the legacy ObjC UIKitDemo with an infinite spin animation;
  if backgrounded instead of killed it crashes the guest. `create-lean-snapshot`
  kills it before preloading and never launches Maps.
- `com.apple.Batteries` is a free slot: binding `UIKitDemo` over
  `Batteries.app/Batteries` plus `slot-Batteries.plist` over its Info.plist at
  runtime works and persists in the snapshot.

## v22 display/compositor fixes (why v21 was slow, glitchy and OOM'd)

Three separate problems in the software Metal/display stack were fixed at the
source; the app-side nudges below are now only a belt-and-braces fallback.

1. **`metalhostd` grew ~10 MB per command buffer and OOM'd the 4 GiB guest.**
   `vkmtl.m` synced every copied buffer (IOSurfaces + plain buffers whose pages
   could not be imported via memfd) before every commit and after every
   completion. `pushToGPU` built a ~2x-sized `wbuf` with `realloc` and
   `pullFromGPU` malloc'd the whole `BUF_READ` reply; under Darling's allocator
   this leaked roughly the copied bytes per frame (5.3 MB copied → ~10 MB RSS
   per CB). At 1x the boot's home-screen strip updated continuously and grew
   `metalhostd` to ~2.7 GB in ~40 s, OOM-killing the guest.
   **Fix** (`docs/patches/x86sim-metalhostd-stream-sync.patch`): `pushToGPU`
   writes the header, prefix and buffer bytes directly to the socket under
   `g_send_lock` (no `wbuf`/`realloc`), and `pullFromGPU` uses
   `vk_call_read_into`: the reader thread reads the reply's 8-byte status and
   payload straight into the destination buffer, with no malloc at all.
   `metalhostd` RSS is now ~145–170 MB and grows by only a few MB over
   thousands of frames.
2. **Partial updates lost unchanged text/buttons.** CoreAnimation allocates
   three display IOSurfaces (the swapchain's rotating surfaces) and renders
   only each surface's dirty bounds into it, relying on the surface's previous
   pixels. A surface that missed an earlier full-screen damage stayed blank in
   the unchanged regions; when a later tap damaged a region on that surface,
   only the changed layer (e.g. the Increment button's label) was drawn over
   blank, so titles, other text or even the button's own shape vanished.
   The host's `SFBDisplayCreateSwapchain` path could not be intercepted via
   QuartzCore's GOT (its `IOSurfaceCreate` call is resolved through
   backboardd / lazy binding; patching backboardd's GOT crashed the host).
   **Fix** (`docs/patches/x86sim-simfb-sync-surfaces.patch`): `SimFramebuffer`
   tracks the three rotating display surfaces and, in `SwapSubmit` (on CA's
   render thread, before CA starts the next frame), waits for the GPU work
   committed so far and copies the present's dirty rect from the presented
   surface into the other two. Every surface therefore has the complete UI;
   partial updates on any surface are correct. `dump` additionally accumulates
   each present's dirty rect onto a persistent frame before publishing it to
   the ring, so ring slots always receive a complete frame. The ring slot is
   copied from the accumulated frame.
3. **Wrong/fallback fonts on first render after restore.** The snapshot
   cleanup killed `fontservicesd` to save memory; after restore the first app
   render raced its cold start and used fallback fonts. v22 keeps
   `fontservicesd` alive in the snapshot (~140 MB; affordable at 1x) and
   preloads both apps, so fonts resolve immediately.

### App-side workaround for the software display compositor (retained as backup)

`FBScene createSnapshot` (host `picture`) is always clean, but the on-screen
display compositor (backboardd → metalhostd → mtlvk/llvmpipe → SimFramebuffer
ring) can still drop unchanged pixels if the surface-sync path is skipped
(e.g. a GPU wait times out). Both sample apps also force a full-screen damage
rect by toggling a nearly invisible full-screen layer:

- **SwiftUIDemo**: `ZStack` with `Color.white.opacity(0.001 + 0.001 * ((count + nudge + (showDetail ? 1 : 0)) % 2))`
  ignoring safe area and `allowsHitTesting(false)`. Every state change dirties
  the whole screen; `onAppear` / `scenePhase == .active` schedule one nudge at
  1.2 s, Increment schedules one at 0.4 s, and Open Detail / Back swap the page
  conditionally (no `NavigationLink` transition) with nudges at 0.08 s and
  0.45 s. The detail page has its own Back button.
- **UIKitDemo**: `UIView.setAnimationsEnabled(false)`, custom buttons, immediate
  Push/Back transitions, and a full-screen white `damageView` above the
  navigation controller (alpha 0.001/0.002, non-interactive). Taps and
  `navigationController(_:didShow:)` toggle it synchronously plus one follow-up
  composite 0.3 s later; `sceneWillEnterForeground` / `sceneDidBecomeActive`
  schedule the same pair 1.2 s after attach. Pending work is cancelled on
  `sceneWillResignActive`.

Do not use host `picture` snapshots as a per-interaction repair loop: each
snapshot allocates surfaces in the host and repeated calls exhausted guest RAM
(~8 snapshots → OOM). Do not use long periodic nudge bursts either. With the
streaming sync the per-composite memory growth is gone, but the nudges still
add extra full-screen composites and latency; the real correctness fix is the
synced display surfaces in `simfb.c`.

## Browser app runner (`public/live.html`)

- Fake home screen: CSS wallpaper, live clock/date widget, real app tiles
  (`UIKit Demo` → `com.apple.Batteries`, `SwiftUI Demo` →
  `com.apple.mobileslideshow`, `GPU Demo` → deploy built-in `AnimationDemo.app`,
  `Deploy App` → pick a local `.app` folder), launch overlay, Home indicator,
  collapsible Logs panel.
- **In-page app deployment.** `Deploy App` (home tile or Logs-panel button) opens
  a directory file picker; `GPU Demo` deploys the built-in `AnimationDemo.app`
  from the server's `/live/builtin-apps` list and turns its tile into a normal
  home app. The browser copies the bundle into its per-tab `/work/deploy/...`
  overlay, asks the server `POST /live/slot-plist` to rewrite the app's
  `Info.plist` (target bundle id, slot executable name, display name) via macOS
  `plutil`, bind-mounts the whole `.app` directory over a free runtime slot in
  launchd_sim's mount namespace (`MobileSafari` → `Preferences` → `Shortcuts` →
  `Files` → `Reminders`), kills any old process for that slot, adds a home icon
  (`data-bundle`), and launches it through the normal `ctl launch` path.
  Deployment is per tab; cold launches take ~7–12 s on the lean host. The GPU
  animation demo has a Pause/Resume button; while paused, frames and m2w batches
  stop completely. Its CoreAnimation animations settle at a steady ~29 fps in
  headless Chrome after the first-frame pipeline compile (28.6 fps measured over
  8.1 s, 19 draws / 63 commands per frame). CoreAnimation drops layer animations
  while a scene is backgrounded, so the demo rebuilds its scene and re-adds the
  animations when it returns to the foreground; switching away and back keeps
  it animating.
- **Browser-drawn status bar over apps.** The host's status bar sometimes
  leaves the clock as a white box or drops it after partial updates, so the
  page draws its own crisp status bar (`#app-status`, matching the app's
  background colour `#f2f2f7` / `#ffffff`, live clock, signal/wifi/battery)
  over the top 54 pt of the app canvas while an app is shown. It is
  `pointer-events: none`, so touches pass through to the canvas. Deployed dark
  apps (GPU Demo) get the `.dark` status-bar style.
- **FPS badge**: `#fps-counter` (top-right under the status bar while an app is
  shown) displays the ring frame rate from `state.fps`; it counts real ring
  draws, drops to `0.0` after 1.5 s without frames (e.g. paused/idle apps), and
  is updated by `updateStats()` every 500 ms.
- **Guest network (kwnet + Wisp proxy)**: the warm snapshot is cold-booted with unkernel
  `net: { kind: 'net', backend: { kind: 'direct' }, mac: '52:54:00:12:34:56' }`
  (`scripts/run-live-node.mjs` reads `LIVE_NET=1` for cold boots and automatically re-enables a
  direct backend with the saved MAC when restoring a snapshot that has `devices.network`). The
  snapshot's `devices.network.mac` is then restored in the browser by
  `public/live-runtime.mjs` using a `wisp` backend: `{ kind: 'net', backend: { kind: 'wisp',
  servers: ['ws(s)://<host>/live/wisp'] }, mac }`, with an optional comma-separated `?wisp=`
  override. `scripts/live-wisp.mjs` is the local server's Wisp-over-WebSocket bridge (validates
  same-origin WebSocket upgrades and proxies guest TCP/UDP streams to the internet via Node
  `net`/`dgram`); `scripts/live-browser-server.mjs` attaches it to `/live/wisp` alongside the
  classic `/live/terminal` upgrade handler. Older snapshots without a `network` device still
  restore with no `net` device (offline). Darwin apps resolve names through
  `/var/run/mDNSResponder` (dnssd IPC v1), not the Linux guest's `/etc/resolv.conf`;
  `scripts/live-guest/mdnsresponder.pl` (seeded to `.simuweb-x86/work/mdnsresponder.pl` and started
  by `GUEST_INIT` on `/root/.darling/var/run/mDNSResponder` and
  `/root/.darling/private/var/run/mDNSResponder`) answers GetAddrInfo/QueryRecord/GetProperty/
  GetPID/Cancel by calling `/usr/bin/getent ahosts` in the guest and returning A/AAAA records.
  It uses `recvmsg(2)` directly to receive the per-operation error-socket fds that dnssd sends
  with shared-connection requests.
- **Preinstalled guest nano**: `scripts/live-guest/nano.tar.gz` (Debian trixie `nano`
  8.4-1+deb13u1 arm64 binary, `/etc/nanorc`, `/usr/share/nano/*.nanorc`, copyright; 169 KiB) is
  seeded to `/work` and extracted by `GUEST_INIT` into the restored guest rootfs when
  `/usr/bin/nano` is absent. Dependencies (`libncursesw6`, `libtinfo6`, libc) are already in the
  base image; `nano --version` reports 8.4 on each fresh tab without apt/network access.
- **Persistent guest home/tools**: `scripts/live-browser-server.mjs` creates
  `.simuweb-x86/persist` (`SIMUWEB_PERSIST_ROOT`) and adds it as the writable `persist` root to
  `scripts/browser-fs-core.mjs` (`POST /fs/{write,create,mkdir,...}?root=persist`).
  `public/live.html` wraps it with `makeWorkspaceFs({root:'persist'})`, `public/live-runtime.mjs`
  mounts it at `/persist` (restored snapshots mount extra host FS paths at boot too), and
  `GUEST_INIT` seeds it once from the base guest (`/home/user`, `/usr/local`) then bind-mounts
  `/persist/home/user` → `/home/user`, `/persist/usr/local` → `/usr/local`,
  `/persist/root/.local` → `/root/.local`, and `/persist/root/.codex` → `/root/.codex`. It also
  seeds `~/.npmrc` with `prefix=/home/user/.local` (on `PATH`) and a `/root/.npmrc` symlink so
  `npm install -g` persists under `~/.local/bin` + `~/.local/lib/node_modules`. Codex's
  `~/.codex` is mounted from a 2 GiB sparse ext4 image (template `scripts/persist-ext4.img.gz`,
  decompressed by the server to `.simuweb-x86/persist/.state/codex-home.img`; attached with
  `losetup --direct-io=on /dev/loop0` and mounted `-o sync`) because SQLite WAL requires real
  POSIX locks/mmap and the 9p host FS does not support it; direct-IO+sync also makes ext4 writes
  durable across abrupt tab closes. The old 9p `.codex` is migrated once (SQLite files dropped)
  and config/auth/session/state DBs persist inside the image. Verified with Codex 0.180: fresh
  `state_5.sqlite`/`logs_2.sqlite`/etc. initialize with WAL, `codex doctor` reports integrity ok,
  and the databases survive closing/reopening a fresh browser. `test/lean-persist.mjs` checks
  home/usr-local/root tools and the `~/.codex` ext4 mount across reopen. `?persist=0` disables
  the `/persist` mount. System apt installs under `/usr`/`/var` are not persisted.
- **Simulator keyboard (simax first-responder socket)**: the x86Sim `simax` dylib loaded into
  launched apps is patched (`docs/patches/x86sim-simax-keyboard.patch`,
  `scripts/build-x86sim-host-shims.sh` builds `$OUT/simax/libsimax.dylib` to replace
  `$WORK/x86sim-payload/host/simax/arm64/libsimax.dylib`; newly launched apps pick it up, while
  processes already resident in the snapshot keep the old loaded image). The patch moves sockets
  from 9p `/work` (where `AF_UNIX` bind returns `EOPNOTSUPP`) to tmpfs
  `/run/user/<uid>/x86sim-ax-<udid>-<pid>.sock`, chmods them `0666`, and extends the `type` op
  with `backspace`, `forwardDelete`, `selectall`, caret `move` (left/right/home/end) and
  delegate-aware `submit` (`textFieldShouldReturn:` + `EditingDidEndOnExit` for `UITextField`,
  newline for other `UIKeyInput`s). `GUEST_INIT` creates `/run/user/0` and `/run/user/501` (777).
  `public/live.html` spawns `PERL_SIMAX` through nsenter as root, feeding it `<pid>\t<json>`
  lines from browser keydown/paste events; the daemon connects to the matching app socket
  synchronously so text/backspace/submit ordering is preserved. Canvas has `tabindex=0`;
  `pointerdown` calls `canvas.focus()`, so in workspace mode the initially focused left terminal
  loses focus when the simulator is clicked (and regains it when the terminal is clicked).
  Browser keydowns ignore `#terminal-panel`/inputs/textarea/contenteditable targets. Printable
  characters are batched for 25 ms into one `insertText`; keys increment `state.keyCount`. The
  simulator HID keyboard service (`simhid key ...`) attaches but its events do not reach app
  first responders on iOS 27.3, so the simax text-input route is used instead.
- **In-tab workspace terminal (Linux guest PTY).** In default workspace mode
  xterm.js (`@xterm/xterm`, `@xterm/addon-fit` served from `node_modules` at
  `/live/vendor/*`) is connected directly to a real `PtySession` inside the WASM
  Linux guest. Once the snapshot is live, `public/live.html` calls
  `vm.spawn('/bin/bash', ['-i'], { cwd: '/workspace', user: 'user', cols, rows,
  env: { TERM: 'xterm-256color', … } })`; `session.output` feeds xterm.js,
  `session.write` sends keyboard input, `session.resize` updates `stty size`,
  and **New shell** opens an additional terminal tab with its own xterm.js instance and guest
  `PtySession` (earlier shells stay alive and are selectable from the tab strip; no host shell
  or `/live/terminal` WebSocket is used). `/workspace` is mounted by
  `public/live-runtime.mjs` from `makeWorkspaceFs` (`public/live-fs.mjs`), a
  writable 9p Fs backed directly by the local server's `/fs/*` GET/POST
  endpoints rooted at `workspaces/ReactNativeDemo/`
  (`scripts/browser-fs-core.mjs`); guest `create`/`write`/`rename`/`unlink`
  operations write the host workspace files immediately; `public/live-rn.mjs`
  polls this tree through the 9p FS, invalidates changed paths, asks the
  in-tab browser packager (`public/live-rn-packager.mjs`) to rebuild only the
  changed modules, and syncs the rebuilt bundle/token.
- **In-tab host terminal + xcodebuild run bridge (classic `?setup=0` mode).**
  The `Terminal` button (classic layout) opens `#terminal-panel` with xterm.js.
  A same-origin WebSocket to `/live/terminal?tab=…` is handled by
  `scripts/live-host-bridge.mjs`
  (minimal RFC6455 server; validates `Origin` is localhost on the server port)
  and relays through `scripts/pty-relay.py` to a real pty running the local
  login shell with `cwd` = repo root, `SIMUWEB_TAB`, `SIMUWEB_SERVER` and
  `scripts/bin` prepended to `PATH`. Input is sent as binary WebSocket frames
  (or JSON resize control), output as binary frames; closing the socket closes
  the shell's process group.
  - `scripts/bin/simuweb` provides `simuweb run <App.app>` and
    `simuweb build [project] [--scheme|--target|--configuration|--derived-data|--no-run]`.
    `build` runs `/usr/bin/xcodebuild -project … -scheme … -configuration Release
    -sdk iphonesimulator -derivedDataPath <tmp> ARCHS=arm64 ONLY_ACTIVE_ARCH=YES
    CODE_SIGNING_ALLOWED=NO build` with inherited stdio (so output streams into
    the terminal), locates the resulting `.app` under `Build/Products`, then
    calls `run`.
  - Each tab opens an EventSource `/live/run-events?tab=<tabId>` and exposes
    its random `tabId` in `window.__live`; the terminal shell gets it as
    `SIMUWEB_TAB`. `POST /live/run-app {tab, path}` registers the host `.app`
    under an opaque id and pushes a `run` event; the page fetches
    `/live/host-app-manifest?id=…` + `/live/host-app-file?id=…&path=…` and
    passes the files to `deployAppBundle` with `reuseKey: host:<bundleId>`, so
    rebuilding/relaunching an app reuses its runtime slot and home icon. The
    slot's old process is killed (and waited for) before the new binary is
    written/mounted.
  - `simuweb run` from another terminal uses the most recently connected tab
    when `SIMUWEB_TAB` is unset. This is local developer build tooling only;
    the shell runs with the local macOS user's privileges, so keep the server
    on `127.0.0.1` and never expose the port. Guest GPU acceleration remains
    entirely in-browser.
  - Tested by `node test/lean-terminal-build.mjs` (real shell echo/probe,
    `simuweb build samples/Playground` -> xcodebuild -> auto-deploy/launch,
    then `simuweb run` relaunch in the same slot with a new pid).
- **Workspace landing page + React Native live reload.** `live.html` (no query) enters
  `workspace-mode`: CSS orders `#terminal-panel` as a left flex column (`order:-1`, clamp width
  ~42vw) and leaves `#stage` (the phone) on the right. The left terminal auto-connects to the
  in-browser Linux guest shell (above) in `/workspace`; `?setup=0` (or `?workspace=0`) keeps the
  classic home-screen layout and its host `/live/terminal` build bridge.
  - `workspaces/ReactNativeDemo` is a React Native 0.89.1 project (sources, Podfile.lock,
    workspace, modified `SceneDelegate.swift`, `LiveTrapFix.c` and `RnFixes.m` tracked;
    node_modules/Pods/build gitignored). `scripts/build-rn-app.sh` builds a Release arm64
    simulator shell into gitignored `artifacts/prebuilt/ReactNativeDemo.app` (~14 MB; no bundled
    JS) and links both app-local shims. `LiveTrapFix.c` emulates ARMv8.3 `fjcvtzs` for Hermes;
    `RnFixes.m` swizzles `RCTViewComponentView.invalidateLayer` so rounded borders use native
    CoreAnimation borders and shrinks any remaining auxiliary border image below the simulator
    CoreAnimation CGImage-contents limit (layer contents images whose pixel buffers cross the
    4 KiB threshold, i.e. >=1024 RGBA pixels, make the app's frames freeze/drop). It also
    swizzles `UIScrollView.layoutSubviews` and strips iOS 26+'s private `ScrollEdgeEffect` /
    `BackdropView` / `LumaTracker` overlay views: their `CABackdropLayer` layers freeze frame
    delivery in this simulator, leaving ScrollView-based apps blank.
  - `SceneDelegate.bundleURL()` prefers `/Volumes/SystemRoot/work/rn/index.bundle`; a 0.25 s
    `DispatchSourceTimer` reads `/Volumes/SystemRoot/work/rn/reload.token` and, when it changes,
    calls `RCTTriggerReloadCommandListeners("simuweb live reload")` (new-arch `RCTHost` reloads
    the bridge/surface from the file). It logs `RN_LIVE_RELOAD`. A near-transparent full-screen
    `damageView` alpha toggle forces full-surface damage commits for the simulator compositor
    after scene activation and live reloads.
  - Page load does not auto-launch the RN app: `live.html` stays on the home screen, prebuilds
    the bundle/watcher in the background, and deploys/launches only when **RN Live** is tapped.
  - Page `bootWorkspaceRn()` (workspace mode) delegates to `public/live-rn.mjs`, which builds
    the bundle **in the browser tab** with `public/live-rn-packager.mjs` (no guest Node download
    and no guest/host Metro process). The packager loads `@babel/standalone` and `flow-parser`
    from the root devDependencies through `/live/vendor/babel.min.js` and
    `/live/vendor/flow-parser-files` (the latter returns the allowlisted flow-parser/flow-estree
    CommonJS sources, executed in the page with small `process`/`Buffer`/`fs`/`path`/`crypto`
    shims). It reads workspace + `node_modules` files through `workspaceFs`, resolves imports with
    Metro-compatible iOS platform extensions and package `exports`/`react-native`/`browser`/`main`
    rules, strips Flow/TypeScript, transforms JSX and CommonJS modules, runs a small
    `codegenNativeComponent` static-view-config pass (needed for Fabric bridgeless view configs),
    and emits a production JS bundle. Transform results are cached per file: after an `App.tsx`
    edit the rebuild re-transforms that file and re-emits the cached module graph (~30 ms), then
    writes `/work/rn/index.bundle` and `/work/rn/reload.token` through `workFs`. A fresh tab's
    initial packager load is ~80 ms and the 502-module initial bundle build is ~1.4 s; RN front
    appears ~14 s after page load including snapshot restore/app deploy. The guest-only
    `rn-metro-preload.cjs` and `.metro-cache.tar.gz` artifacts were removed.
  - `public/live-fs.mjs` `makeWorkspaceFs` caches stat/readdir/small-file reads; changes are
    invalidated by `public/live-rn.mjs`. The page polls source files through fresh workspace FS
    calls (ignoring dotfiles including `.App.tsx.swp`, `node_modules`, `ios`, `android`,
    `__tests__`, `vendor`); on change it invalidates changed paths, rebuilds incrementally in the
    browser, and bumps the token. Host edits and guest terminal edits both work; the native reload
    command itself takes a few seconds in the simulator (full JS bundle re-evaluation).
  - The local `scripts/live-browser-server.mjs` spawns no Metro/hermesc child and serves no
    `/live/rn/*` endpoints; its only roles are static files, vendored Babel/flow-parser assets,
    ranged snapshot/cache, `/fs/*` workspace/work/runtime fs, classic `/live/terminal` and
    `/live/wisp`.
  - Native shell still rebuilds on the host for now (`scripts/build-rn-app.sh`); moving
    `clang`/`swift-frontend`/`ld` into the WASM guest (option 1) remains the next step for native
    edits. JS/TS edits need no native rebuild. Verified end-to-end by `node test/lean-rn-live.mjs`
    (workspace layout, in-guest Linux shell probe in `/workspace`, RN boot with the browser
    packager, separate terminal tabs for **New shell**, in-guest terminal edit of `App.tsx`,
    incremental browser rebuild, native reload, repainted background, and a ScrollView
    regression reload). Guest internet + BrowserDemo verified by
    `node test/lean-network-browser.mjs` (eth0/DHCP/DNS, guest curl HTTP 200 through `/live/wisp`,
    `URLSession` HTTP 200 from inside `BrowserDemo.app` exercising guest `mDNSResponder` DNS + TLS,
    and browser-keyboard typing/backspace/Return editing the URL field to
    `https://example.com/?kbd=1`). `lean-rn-live` also checks that clicking the simulator canvas
    moves focus off the workspace terminal.
- **Home is a pure browser overlay.** `goHome()` does not send the host's
  `goHome` command; it hides the app canvas behind the HTML home screen and
  remembers `guestFront = {bundle,pid}`. Returning to the same app confirms
  `state` and reveals its already-rendered frame instantly (no guest scene
  transition, no extra full-screen composite). Clicking the other app goes
  through `ctl launch`, and the host backgrounds the previous app as part of
  presenting the new one. This saves several hundred MB of compositor memory
  and makes Home/return effectively instant.
- Guest control: `startCtlDaemon` runs one `perl` daemon inside launchd_sim's
  mount namespace connected to `simuweb-home.sock`; requests are queued with
  ids, responses matched in order. After the ring address is found, the daemon
  can refresh the page map without starting another guest shell.
  `startTouchDaemon` runs the simhid touch
  daemon (`/work/device-a64/data/hid/simhid.sock`); canvas pointer events send
  normalized touch down/move/up. `startSimaxDaemon` runs the guest Perl
  keyboard bridge (`PERL_SIMAX`) that forwards browser key events to the front
  process's `/run/user/<uid>/x86sim-ax-*.sock`; click the canvas to focus the
  simulator keyboard, click the terminal to focus the guest shell.
- `launchApp`: `ctl launch` (20 s timeout) then polls `ctl state` (up to 15 s
  per poll). It waits for a front scene with layers and a recent frame with
  visible content below the navigation bar. A launch that stays stuck times
  out and offers a return to Home.
- Ring reader: scans guest RAM for `SFBR` v2 (`public/live-runtime.mjs`),
  resolves backboardd's ring vaddr → PFNs via `/proc/<bbPid>/pagemap` (base64
  `dd`), copies the latest slot (stride-aware) and draws BGRA to canvas via
  `requestAnimationFrame`.
  - A frame after an idle gap can use reallocated pages. The reader refreshes
    the page map (via the ctl daemon's `readPagemap` fast path), validates the
    slot's dimensions and sequence, and rechecks the slot after copying before
    drawing it. A uniform-colour frame (ignoring the top status-bar strip) is
    skipped while an app is visible so host-only/blank frames cannot blank it.
- Warm detection uses the initial guest process list to identify SimuWebHost.
  `setup=0` also skips the older SpringBoard setup recipe.

## Creating the warm snapshot (`scripts/create-lean-snapshot.mjs`)

Inputs: the v22-base snapshot/cache + `artifacts/demo-apps` (from
`scripts/build-demo-apps.sh`). Outputs: the v22 snapshot/cache by default
(overwrites; override with `LIVE_SNAPSHOT`/`LIVE_CACHE_IMG` and
`OUT_SNAPSHOT`/`OUT_CACHE`). Build from the clean **base** snapshot, never by
restoring the previous app snapshot and preloading again: the previous apps
are already resident and preloading again accumulates compositor state.
For a different base, pass its snapshot/cache explicitly (the v19 base still
works with the legacy slot mounts, but v22 is the 1x/streaming/synced base).

1. Deploy `UIKitDemo.app/UIKitDemo`, `SwiftUIDemo.app/SwiftUIDemo`,
   `slot-Batteries.plist`, `slot-Photos.plist` into `$WORK/demo-apps/`, and
   remove stale `preload-*.png`.
2. Clone `cache-smp4v22-base.img` → `cache-smp4v22.img` (APFS `cp -c`, copy
   `.kwsnap`), remove stale logs/flags.
3. Restore the base under Deno `scripts/run-live-node.mjs` with
   `LIVE_SNAPSHOT_SAVE=OUT_SNAPSHOT`,
   `LIVE_SNAPSHOT_TRIGGER=$WORK/snapshot-trigger`, `LIVE_GUEST_WATCH=0`,
   port 5220.
4. Bind `UIKitDemo` + `slot-Batteries.plist` over `Batteries.app`, and
   `slot-Photos.plist` over `Photos.app/Info.plist` in launchd_sim's namespace
   (targets that are already bind-mounted in the base are left as-is; their
   source files in `/work/demo-apps` were updated in step 1).
5. Kill the old preloaded apps/orphans (`lean_kill_old.sh`); wait for host
   `state.home == 1`.
6. Preclean `DataMigration`/`datamigrator`/`migrationpluginwrapper`/`profiled`/
   `ManagedSettingsAgent`/`carkitd` (3 rounds) so app launches are not starved.
7. Preload `com.apple.Batteries` then `com.apple.mobileslideshow` via
   `ctl launch`, polling `state` until front+layers. First launches can block
   the host main thread for minutes in software pipeline compilation (a 15/31
   pass launch CB took ~150–170 s on lavapipe; an 18-draw luma frame took
   ~10 s). The script therefore polls `state` with a short timeout, logs
   `host busy` instead of queueing `picture` requests while the host is
   blocked, and only calls `picture` once the host is responsive. At 1x a
   painted 402x874 PNG is ~18 KB while a blank one is a few KB; the script
   removes any old file, requires a fresh mtime and size > 8 KB before moving
   on. `preload-*.png` in the work tree are the verification images
   (18,234 B UIKit; 18,168 B SwiftUI).
8. `goHome` (retry while the host is busy; both apps stay running in the
   background with `presented:0`, `layers:0`).
9. Cleanup: kill crash-loopers + `MTLCompilerService` + watch loops
   (`memguard.sh`, `sb-snap.sh`, …), run `/work/quiesce.sh`, lower OOM score
   of host/backboardd/metalhostd/mtlvk/launchd_sim, `sync`, resume all stopped
   (`T`) tasks with `kill -CONT` (without this, snapshot save fails with
   `errno 16, mldr[pid]:T did not park`). **Keep `fontservicesd` alive** (v22).
10. Wait for the compositor to be quiet: no unresolved `mtlvk hang:` report in
    `$WORK/gpu/a64/mtlvk.log` for 2 s (`COMPOSITOR_IDLE true`), then write
    `snapshot-trigger`; wait for `OUT_SNAPSHOT` (no `.tmp`) and log the KWSNAP
    header. Do not save while a heavy CB is in flight (see trap 9).

## Traps and lessons (all verified in this stack)

1. **Two apps max in 4 GiB.** Three preloaded apps (UIKit + SwiftUI + Playground)
   still exceed the guest's memory budget under load. v22 leaves ~2.5 GiB
   available at home and ~2.5 GiB after the full interaction flow (v21 ended
   with 41 MiB free); still avoid launching a third app in the same 4 GiB guest.
2. **Build thin arm64 binaries.** Default `xcodebuild` for the simulator made
   universal `x86_64+arm64` binaries; in the guest the fat Swift binary crashed
   at `_main` (SIGILL) and ObjC binaries failed with `Invalid selref`. Use
   `ARCHS=arm64 ONLY_ACTIVE_ARCH=YES`.
3. **Never SIGSTOP tasks when saving.** Resume every `T` task with `kill -CONT`
   right before the trigger. Never kill/restart `backboardd`/`metalhostd` on a
   working snapshot, and never `drop_caches` after 9p-backed code is mapped
   (restored mappings lose their 9p fids → EIO/SIGBUS).
4. **Clean SpringBoard.app Info.plist.** Runtime SpringBoard Info.plist's
   `FBDisplayManagerTransformer=SBFBSDisplayTransformer` crashes
   `FBDisplayManager sharedInstance` in the lean host (no SpringBoard.framework).
5. **Kill the old Maps process before it backgrounds.** The v19 snapshot
   preloaded the legacy ObjC UIKitDemo on `com.apple.Maps` with an infinite
   rotation animation. Left running it burns CPU; backgrounded it crashed the
   guest (SIGBUS/SIGSEGV). `create-lean-snapshot` kills it first.
6. **`DataMigration` spins forever after restore** (datamigrator ~95 % CPU and
   respawns). Kill it in loops before preloading and in cleanup before save;
   otherwise app launch takes 60–90 s and `ctl state` times out.
7. **Continuous animations starve the guest.** The software compositor
   (`mtlvk`/`metalhostd`) plus a 60 fps CABasicAnimation saturates the 4 vCPUs
   and starves `kwtty`/the host. The home-screen 246x4 strip still updates at
   ~8 fps (cheap now); avoid long full-screen animations.
8. **Partial display updates corrupt frames if display surfaces diverge.**
   Fixed in v22 by syncing the three rotating swapchain surfaces in
   `simfb.c` (`SwapSubmit` copies each present's dirty rect to the other two
   after the GPU finishes) plus dirty-rect accumulation into the ring. The
   app-side nudges are kept as a fallback but are no longer the primary fix.
   - Do **not** lower `MTLVK_VRAM_MIN_PIXELS` to 300,000 to VRAM-proxy the 1x
     screen: that made app launch frames hang (~168 s) and subsequent luma
     compute frames stall for minutes. Keep mtlvk's default 1,000,000.
   - Do **not** try to alias the surfaces by patching `IOSurfaceCreate` in
     QuartzCore/backboardd: QuartzCore's call is not a plain resolved GOT
     entry and patching backboardd's GOT crashed `SimuWebHost` during boot.
9. **Never snapshot while a heavy CB is in flight.** A 15/31-pass home-screen
   icon or app-launch CB paused in the base snapshot resumed in the restored
   VM and blocked the host main thread for ~168 s (all `ctl` calls timed out).
   The watch and create scripts check `mtlvk.log` for unresolved `mtlvk hang:`
   entries before triggering the snapshot. The continuous 246x4 strip can keep
   the ring seq changing, so the idle check looks at mtlvk hang state rather
   than ring stability.
10. **SwiftUI first frame is slow; first app frames can compile for minutes.**
    `layers > 0` appears 20–30 s before the first painted frame on a cold/
    preloaded launch. On a fresh base the first UIKit launch can also spend
    ~170 s compiling its launch-frame pipelines and ~10 s on the luma compute
    frame, blocking the host. The create script waits patiently (short-timeout
    `state` polling, fresh `picture` check > 8 KB) instead of treating a ctl
    timeout as failure. The final snapshot captures the compiled pipelines, so
    browser launches are fast.
11. **`loadspringboard` needs retries on slow boots.** Its one-shot loader
    waits only ~20 s for `/work/display-ready`; v22's plist sets
    `RunAtLoad=true` and `StartInterval=20` so it retries instead of exiting
    before a slow cold boot's display is ready.
12. **`com.apple.Maps` control launch is broken** (`app<com.apple.Maps>:<invalid>`
    → host crash in `didRemoveProcess:`); `MobileSafari`/other slots can host
    apps, but only `Batteries` (runtime-bound) and `Photos` (v19 mount) are used.
13. **Legacy touch bridge vs simhid.** `run-live-node` `/touch` writes the old
    `/work/applog` mailbox unless `app-focus` exists; the browser page uses its
    own perl daemon on `/work/device-a64/data/hid/simhid.sock` (simhid touch),
    which is what reaches apps launched by the lean host.

## Files

- `scripts/lean-homescreen.m`, `scripts/build-lean-host.sh`,
  `scripts/lean-host-Info.plist`, `scripts/lean-host-entitlements.plist` — lean
  host source/build.
- `samples/{UIKitDemo,SwiftUIDemo,AnimationDemo,Playground,BrowserDemo}/` — Xcode projects and
  sources (`AnimationDemo` is the deployable GPU animation demo; `BrowserDemo` is the simple
  URLSession/text browser for guest internet checks).
- `scripts/build-demo-apps.sh` — xcodebuild + slot Info.plist generation.
- `scripts/create-lean-snapshot.mjs` — v22-base → v22 preload/save pipeline.
- `public/live.html`, `public/live-fs.mjs`, `public/live-runtime.mjs`,
  `public/live-guest.mjs`, `public/live-m2w.mjs`, `public/live-rn.mjs` (workspace
  controller/watcher) + `public/live-rn-packager.mjs` (in-browser Babel/flow-parser packager), `public/m2w/*` (WebGPU executor,
  `gpustate.mjs`, `statefile.mjs`, formats/framerate; `airwgsl_js.wasm` is local/gitignored),
  `unkernel/live-worker.js` — browser runner/runtime.
- `scripts/live-browser-server.mjs` — static + ranged snapshot/cache + `/live/m2wgpu` +
  `/live/builtin-apps` + `/live/builtin-app-file` + `POST /live/slot-plist` + `/fs/*` +
  `/live/manifest` + `/live/stats` + WebSocket upgrades `/live/terminal` and `/live/wisp`
  (no Metro/hermesc process; bundler runs in the tab)
  (prefers the 27.3 m2w snapshot, then the 27.3 CPU fallback, then v21/v20; versioned cache URL
  keeps already-open older tabs working). `scripts/live-wisp.mjs` is the Wisp TCP/UDP proxy for
  guest `kwnet`.
- `test/lean-app-runner.mjs` — end-to-end Playwright verification.
- `test/lean-animation-deploy.mjs` — Playwright verification for built-in/local app
  deployment, the GPU animation demo, and Pause/Resume frame+m2w control.
- `test/lean-network-browser.mjs` — guest internet (`eth0`/DHCP/DNS + curl HTTP 200 via
  `/live/wisp`), `BrowserDemo.app` `URLSession` HTTP 200 and simulator-keyboard URL edit
  verification.
- `test/lean-persist.mjs` — persistent `/persist` home/tool mounts across closing and reopening
  a fresh browser.
- `docs/patches/x86sim-metalhostd-stream-sync.patch` — streaming `vkmtl` buffer
  sync (no per-frame malloc/realloc).
- `docs/patches/x86sim-simfb-sync-surfaces.patch` — synced display surfaces +
  dirty-rect accumulation in `SimFramebuffer`.
- `docs/patches/x86sim-simax-keyboard.patch` — simax sockets on tmpfs `/run/user` plus
  backspace/forward-delete/select-all/caret-move/submit text-input operations.
- `scripts/build-x86sim-host-shims.sh` — applies the host-shim patches to the original
  sources in `$WORK/x86sim-payload/host/` and compiles them with the
  iPhoneSimulator SDK (`xcrun --sdk iphonesimulator clang`), including
  `$OUT/simax/libsimax.dylib`.
- `/tmp/opencode/backup-lean/v22/` — originals (`metalhostd.orig`,
  `SimFramebuffer.orig`, `start-mtlvk.orig`, `loadspringboard.plist.orig`,
  `launchd_bootstrap.plist.orig`, `SpringBoard.plist.orig`, …) and the patched
  sources/binaries (`patched/vkmtl.m`, `patched/metalhostd`,
  `patched/simfb.c`, `patched/SimFramebuffer`).
- `$WORK = /tmp/opencode/simuweb-smp4` — work tree (`leanhost`, `demo-apps/`,
  `preload-*.png`, `appout.log`, `apperr.log`, `leanhost.log`, `slot-*.plist`,
  `gpu/a64/mtlvk.log`, `simfb.ring`).
- `/tmp/opencode/attrapp/` — reference attrapp clone.

## Evidence (final m2w run, 2026-12-24)

From `/tmp/opencode/lean-app-runner-final.log` (`node test/lean-app-runner.mjs`
against the default server on port 5192, exit 0, all assertions passed):

- Snapshot: `.simuweb-x86/snapshots/warm-lean-snapshot-27.3-m2w.snap` (2,701,745,040
  bytes, 41,221 chunks) + `.m2wgpu` (6,008,009 bytes), built from the rebuilt
  `-m2w-base` snapshot (2,519,562,109 bytes, sidecar 4,515,950 bytes).
- Browser restore: `restoreMs = 1899 ms`, page live in 3307 ms; guest at home
  ~1.93 GiB used / ~1.96 GiB available.
- UIKit Demo front in 1421 ms; Tap +1 visible in 992 ms; Push Page visible in
  1097 ms; Home overlay 1 ms; return to UIKit 204 ms.
- SwiftUI Demo switch 1425 ms; Increment new ring frame in 408 ms; Open Detail
  visible in 390 ms; Home 0 ms.
- End of flow: ~1.94 GiB used / ~1.95 GiB available; `m2w` report shows
  `droppedDraws: 0`, `droppedDispatches: 0`, `droppedBatches: 0`, `refusals: 0`,
  `pipelineErrors: 0` (the sidecar carries `GPU batch 1959/2084 timed out`
  notes from the Deno base/warm build; see the m2w caveat above).
- Direct perf diagnostic: `/tmp/opencode/diag-perf-rich60.log`.

### In-page deploy + GPU animation evidence (2026-12-24)

From `/tmp/opencode/lean-animation-deploy-new.log` (`node test/lean-animation-deploy.mjs`,
default server, Chrome; exit 0):

- `GPU Demo` tile deployed built-in `artifacts/demo-apps/AnimationDemo.app`
  into the free `MobileSafari.app` slot (`com.apple.mobilesafari`), mounted the
  whole `.app` directory, launched cold to front in ~7.8 s.
- Once first-frame pipelines compiled, frames and `m2w` batches advanced
  together (`draws 15 → 58`, `m2w 24 → 67` over 2 s in the test; steady
  `fpsMeasured = 28.62` over 8.14 s in `/tmp/opencode/diag-perf-rich60.log`),
  with 19.1 draws and 63.2 commands per frame, ~2.55 ms host WebGPU work per
  batch, and 0 dropped draws/batches. Signal-storm RPCs dropped from the
  dominant rate to negligible/absent; darlingserver ~49% and backboardd
  CoreAnimation ~23% CPU (down from the pre-fix RPC starvation).
- Tapping **Pause Animation** logged `ANIM_DEMO paused` and froze both frames
  and m2w batches with the FPS badge dropping to `0.0`; **Resume Animation**
  logged `ANIM_DEMO resumed` and frames resumed.
- Selecting local `artifacts/demo-apps/Playground.app` through `#deploy-input`
  (the `Deploy App` path) deployed it into the next free slot
  (`Preferences.app` / `com.apple.Preferences`), added a `Playground` home
  icon, and launched cold to front in ~7.0 s; final report showed
  `droppedDraws: 0`, `droppedDispatches: 0`, `droppedBatches: 0`, no page errors.

## Evidence (final v22 run)

From `/tmp/opencode/runner-v22-final.log` and `/tmp/opencode/runner-*.png`
(`node test/lean-app-runner.mjs`, exit 0, all assertions passed; a second
consecutive run `/tmp/opencode/runner-v22-final2.log` also passed exit 0):

- Browser restore: `restoreMs = 1958–2058 ms`, page live in 3.25–3.42 s; guest
  at home ~1.42–1.43 GiB used / ~2.55 GiB available (v21: ~2.69 GiB used).
- UIKit Demo front in 2.03–2.23 s; Tap +1 visible in 1.19–1.20 s; Push Page
  visible in 1.41–1.51 s; Back returns cleanly; Home overlay 0 ms; return to
  UIKit 202 ms.
- SwiftUI Demo switch 1.82–2.02 s; Increment → new ring frame in 612–614 ms;
  Open Detail → clean orange detail page in 690–692 ms; Back returns cleanly.
- End of flow: ~1.45–1.48 GiB used / ~2.51–2.53 GiB available (v21: 3.95 GiB
  used / 41 MiB available); `metalhostd` RSS ~168–172 MB (v21: ~2.4 GB); no
  page errors.
- Stress flow (`/tmp/opencode/stress.log`, screenshots `stress-*.png`):
  SwiftUI Increment ×6 at 450 ms intervals → full UI (`title`/`demo`/`count`
  ink present, blue button present), Open Detail clean, Back clean, then three
  UIKit↔SwiftUI switch cycles: memory stayed 1.45–1.48 GiB used, all text and
  controls present on every frame.
- Screenshots: `runner-uikit.png`, `runner-uikit-tap.png`,
  `runner-uikit-push.png`, `runner-uikit-back.png`, `runner-uikit-resume.png`,
  `runner-swiftui.png`, `runner-swiftui-tap.png`,
  `runner-swiftui-detail.png`, `runner-swiftui-back.png`,
  `final2-swiftui-inc1/3/5.png`, `final2-uikit-tap3.png`, `stress-*.png`.
- Snapshot save: `COMPOSITOR_IDLE true`; cleanup memory 1.44 GiB used / 1.98
  GiB free / 2.55 GiB available; final snapshot 2,484,086,453 bytes, 37,900
  chunks (base snapshot 2,694,860,370 bytes).
- Workdir patches compiled with the iPhoneSimulator SDK (clang
  `-target arm64-apple-ios17.0-simulator`, `-dynamiclib`/Mach-O executable);
  patched binaries are the ones running in the v22 snapshot.
