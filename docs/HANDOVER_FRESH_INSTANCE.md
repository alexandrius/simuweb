# Fresh-instance handover — SimuWeb iOS 27.2 SpringBoard

_Status: 2026-12-14, after run-204. Real SpringBoard in minimal-scene mode produces an advancing SFBR `simfb.ring` (seq 40 → 106+ verified); full Home Screen still blocked._

> **Update after run-204 (read this first) — real SpringBoard frame achieved.**
>
> - **Cache patch:** booting the writable dyld-cache copy
>   `/tmp/opencode/cache-patched.img` with `LIVE_CACHE_IMG=...`,
>   `LIVE_CACHE_RW=1`, `LIVE_CACHE_PATCH=1` replaces the unsupported
>   `LDAPR x9,[x8]` at libc++ `0x1532c` (file `0x1421732c`) with `LDAR`
>   (`09 fd df c8`). This removes the old ~13.8 min libc++/CoreText SIGILL.
> - **Minimal scene:** `port/syncxpc/skip-orb-prewarm.m` (gated by
>   `SIMUWEB_MINIMAL_SCENE=1`) replaces the scene configure with a 240×240 red
>   window, creates the scene's `SBMainDisplaySystemGestureManager` on the
>   `SBWindowSceneContext` (otherwise `_finalizeStartupAfterScenesDidConnect:`
>   hits nil-argument guards), skips `_completeStartupAfterMainSceneConnect:`,
>   `_finalizeStartupAfterScenesDidConnect:` and `_initializeDeferredItems`
>   (Home Screen/icon/deferred controllers require the full configure and trap
>   on nil), and runs a 500 ms main-queue color-cycle timer to force commits.
> - **Ring mirror:** `/work` (9p) rejects writable file `MAP_SHARED` mmap, so
>   patched `.simuweb-x86/unkernel/x86sim-payload/host/simfb/simfb.c` maps an
>   anonymous shared ring and mirrors payload+header into `simfb.ring` with
>   `pwrite()`. Rebuilt
>   `x86sim-payload/host/simfb/arm64/SimFramebuffer.framework/SimFramebuffer`
>   is in the work tree and seed.
> - **Result (run-204):** real SpringBoard[581] alive at 16–17 threads,
>   ~1.3–1.4 GB, **0 CXA-THROW / 0 MALLOCSHIM-CRASH**; backboardd logs
>   `simfb: frame ring /Volumes/SystemRoot/work/simfb.ring mirrored` and
>   `simfb: frame 1 1206x2622 (display 1)`. `simfb.ring` is a valid SFBR v2
>   51,023,872-byte ring (1206×2622 stride 4864, 4 slots) advancing
>   seq 40 → 50 → 64 → 101 → 106. `scripts/verify-live-frame.sh` reports
>   `PASS ... ring_seq=106`. Artifacts:
>   `artifacts/real-springboard-frame.png`,
>   `artifacts/real-springboard-ring.sfbr`.
> - **Not yet solved:** full Home Screen startup. With the real configure,
>   SpringBoard reaches Home Screen widget layout but loops on
>   `SBHWidgetStackViewController` exceptions while `iconservicesagent`
>   crash-loops SIGILL; skipping the icon model or removing iconservicesagent
>   did not produce a frame. Everything in the minimal scene is the real
>   SpringBoard app; Home Screen/finalize/deferred items are bypassed.
> - **Reproduce:** `bash experiments/2026-12-07-cm-crash/run-204.sh` (uses
>   `/tmp/opencode/cache-patched.img`; live work tree
>   `/tmp/opencode/simuweb-full.5`). Details in
>   `experiments/2026-12-07-cm-crash/README.md` (Experiment 194–204).
>
> **Update after run-152/157.**
> `LIVE_TRACE_FAULTS=0` worked: SpringBoard started at the 600 s fallback and
> ran to the end of the 5400 s wall budget with **no signal-11 loop** (one
> sample at `pc=0x1c1821774`, no `MALLOCSHIM-CRASH`). It never rendered
> because the main thread parked on a sync XPC to
> `com.apple.metal.simulator.SpringBoard`.
>
> Root cause: the aarch64 Metal stack had been pruned. `gpu/a64/start-mtlvk`
> was missing (`MTLVK-RC=127`), and `gpu/a64/lavapipe` had lost
> `libvulkan_lvp.so`, the real `libvulkan.so.1.4.309`, `libLLVM.so.19.1`, and
> ten X11/Wayland/drm libraries. metalhostd therefore retried
> `connect .../mtlvk.sock errno 2` and refused clients.
>
> Run-157 restores the stack: llvmpipe loads, mtlvk listens on
> `/dev/shm/mtlvk.sock` (the socket path is **argv[1]**, not an env var),
> `conn0` connects, and metalhostd serves all four
> `com.apple.metal.simulator.*` services. `com.apple.accountsd` was also
> removed from `loaduser` (it was spinning in a libc++abi `std::bad_alloc`
> terminate loop and wrote 424 MB).
>
> Run-158 found the next layer: **lsd was dying at `-[_LSDefaults init]`**
> with `Error getting container url (WRITE_METADATA_DICTIONARY)` and then
> spinning in the same libc++abi terminate loop (14.7 MB, ~15 % CPU), so
> SpringBoard waited on a dead LaunchServices daemon. `LIVE_CM_TMPFS=all`
> (Containers tree on tmpfs) fixes it: lsd starts cleanly, and SpringBoard
> now runs UI configuration instead of parking at startup.
>
> **Fake SpringBoard frame achieved (2026-12-13):** the standalone
> `SimuWebShell` fixture produces an advancing `SFBR` ring (160×348,
> ~33 fps). Recorded in `artifacts/fake-springboard-frame.png` and
> `artifacts/fake-springboard.mp4`. This proves the SpringBoard-independent
> display path end to end.
>
> **Real SpringBoard blocker (run-158–177):** much improved but not fixed.
> `print-fatal-signals` captured the old SIGSEGV in
> `libsystem_sim_platform` (`0x25f18c570`, NULL format string); a
> `DYLD_INTERPOSE` shim (`port/asl-noop`) plus restoring `/work/libsimshim.dylib`
> removed it. Nine missing `loaduser` job plists (systemstatusd, biomed,
> biomesyncd, fontservicesd, tccd, linkd, appprotectiond, carkitd,
> ManagedSettingsAgent, managedconfiguration) were restored from the runtime;
> SpringBoard now survives ~9–11 min and reaches configuration/biome.
> The remaining crash is SIGILL in `libc++.1.dylib` (`0x1d421732c`, LR in
> CoreText) — an uncaught C++ exception during CoreText/font work. The
> rebuilt `port/loadspringboard` helper restarts a crashed SpringBoard every
> 60 s (run-177).
>
> Run-181/182: the invasive minimal scene now installs (replaces the scene
> configure, skips `_completeStartupAfterMainSceneConnect:`), creates a red
> window, and survives the old CoreText crash point, but the window/CA commit
> throws `std::bad_alloc` and still produces no frame. Run-183 staged the
> 380 MB of fonts via `LIVE_STAGE_HOT`; the real path still dies in
> libc++/CoreText after ~14 min and the next attempt sat in `D` (disk sleep)
> on 9p runtime I/O.
>
> **CoreAudio loop fixed (run-188–193):** a `__cxa_throw` interposer found
> 14,513 `CAException` throws from `libsimaudio`'s
> `my_AddPropertyListenerBlock`. Returning `ERR_OBJ` for non-owned block
> listeners (instead of forwarding to the missing HAL or silently recording)
> removed the loop: SpringBoard[480] ran 22 threads / 1.37 GB with **0
> exceptions**. The remaining crash is SIGILL at `libc++ 0x1d421732c` =
> **`LDAPR x9,[x8]`**, LR CoreText, ~13.8 min. mallocshim has an LDAPR SIGILL
> emulator but no LDAPR log appears for this crash — the signal reaches a
> child mldr thread/path where the handler does not take effect. This is the
> current blocker to a real frame.
>
> The restored `gpu/a64` stack (mtlvk, start-mtlvk, lavapipe + LLVM/deps) is
> now in `.simuweb-x86/unkernel`, and the preflight heals
> `run-app-simenv.sh`, `run-launchd-boot.sh`, `displaylink.dylib`,
> `libsimshim.dylib`, and `asl-noop.dylib` as well.
>
> **Normal Xcode apps** (tested with `test/fixtures/xcode-sample`) launch and
> log `SAMPLE-APP main`, but hang inside `UIApplicationMain` before
> `didFinishLaunching` for 10+ min, with no window and no ring. They need the
> SpringBoard/FrontBoard display path; only the offscreen fake shell (which
> writes the ring itself) produces frames.
>
> The restored `gpu/a64` stack (mtlvk, start-mtlvk, lavapipe + LLVM/deps) is
> now in `.simuweb-x86/unkernel`, and the preflight heals
> `run-app-simenv.sh` and `displaylink.dylib` as well.
>
> See the Experiment 152–163 and fake-shell sections in
> `experiments/2026-12-07-cm-crash/README.md`.

## One-screen summary

**Goal:** get the iOS 27.2 simulator `SpringBoard` running under the
unkernel/Darling stack to emit a real `simfb: frame` (an advancing SFBR ring),
then record it. The WASM product path is the main track; the native QEMU arm64
track is paused and its images were removed in the 2026-12-13 cleanup.

**What is now working:**

- The unkernel WASM VM boots, Darling/darlingserver/mldr run, `launchd_sim`
  starts, and the core user services (backboardd, runningboardd, cfprefsd,
  lsd, notifyd, logd, configd_sim) come up.
- **The simfb display is finally working.** Backboardd logs:
  `simfb: host framework loaded`, `simfb: SFBConnectionCreate`,
  `simfb: display 1 1206x2622 (/Volumes/SystemRoot/work/simfb.ring)`, and a
  `swapchain 1206x2622 mode 2 display 1`. The harness creates
  `/work/display-ready`.
- The display fix was restoring the full 70 MB `x86sim-payload` from the
  complete seed. The live tree had only 280 KB and an empty
  `host/simfb/arm64/SimFramebuffer.framework`; without the 62 KB
  `SimFramebuffer` binary backboardd cannot create the display.

**What is still blocked:**

1. **Real SpringBoard dies with a host/mldr SIGILL ~9–12 min after start**
   (runs 158–163), during scene/icon startup. SpringBoard and
   iconservicesagent both exit; the guest `MALLOCSHIM-CRASH` handler never
   sees the signal, so it is a JIT/host trap, not a guest fault. No real
   SpringBoard frame yet.
2. **The minimal-scene workaround is blocked by the same SIGILL.** The
   working overlay shim is in `port/syncxpc/skip-orb-prewarm.m` (armed by
   `SIMUWEB_MINIMAL_SCENE`), but SpringBoard crashes before a scene connects.
3. **The Proactive `_exit(2)` is parked** (`SIMUWEB_IGNORE_EXIT2=1`) and is
   not the current blocker. The TBI fault loop is gone with
   `LIVE_TRACE_FAULTS=0`.

**Safest next experiment:** capture the host SIGILL PC/instruction (guest
core dump or mldr instrumentation), then extend the mallocshim emulation for
that instruction. The fake-SpringBoard shell already proves the display path
and is recorded in `artifacts/fake-springboard.mp4`.

## Key paths

```sh
REPO=/Users/alex/Development/SimuWeb
WORK=/tmp/opencode/simuweb-full.5
SEED=/Users/alex/Development/SimuWeb/.simuweb-x86/unkernel
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
```

- `WORK` is the live 9p work tree used by the VM. It must be the complete
  payload; the preflight heals missing pieces from `SEED`.
- `SEED` is the complete repo payload (`kwbox`, `darling-x86sim`,
  `device-a64`, `x86sim-payload`, `unkernel`, runtime/cache images).
- `EXP` has the run scripts `run-148.sh` … `run-151.sh` and the historical
  record. `experiments/2026-12-07-cm-crash/README.md` is the detailed
  experiment log; `docs/HANDOVER_NEXT_LLM.md` is the older long handover.
- `docs/LLM_HANDOVER_NEXT.md` is a still older chronological handover.

## Current live state (run-151)

- Display: **up**. The last backboardd log has
  `simfb: display 1 1206x2622 (/Volumes/SystemRoot/work/simfb.ring)` and
  `swapchain 1206x2622 mode 2 display 1`.
- Loader: live/seed `com.simuweb.loadspringboard.plist` currently runs
  `/bin/loadspringboard`, `StartInterval=30`, no `WatchPaths`. The helper is
  staged into the runtime root by a tmpfs bind over `/runtime/bin`
  (`cmMount` in `scripts/run-live-node.mjs`).
- Run-151's `loadspringboard.log` proves the helper ran:
  `loadspringboard: start pid=68 ready=0`, `wait end ready=1`,
  `ready=1, loading SpringBoard`, `launchctl exited 0`; then
  `.springboard-loaded` at 05:18:34. No SpringBoard PID ever appeared.
- `sb-snap/progress` ended at `pid= ring=0`; `simfb.ring` is absent/0.
- `LIVE_TRACE_FAULTS=0` is in `run-151.sh`; `run-live-node.mjs` only sets
  `DSERVER_TRACE_FAULTS=1` when `LIVE_TRACE_FAULTS === '1'`.
- Stale files to clear at the next run start:
  `/tmp/opencode/simuweb-full.5/display-ready` and
  `/tmp/opencode/simuweb-full.5/.springboard-loaded`. The run scripts remove
  them; do not reuse them manually.

## What was fixed recently

1. **Display framework:** restored the full `x86sim-payload` (70 MB) from
   `SEED`; the live tree had 280 KB and no `SimFramebuffer`. The
   `run-live-node.mjs` preflight now heals the payload whenever
   `host/simfb/arm64/SimFramebuffer.framework/SimFramebuffer` is missing.
2. **Launchd payload:** restored `com.apple.backboardd.plist`,
   `com.apple.containermanagerd.system.plist`, `com.apple.syslogd.plist`, and
   the missing staged jobs (cfprefsd ×2, configd_sim, containermanagerd,
   iconservices, logd, lsd, notifyd, runningboardd, simuweb.fixture,
   simuweb.loadmetal, x86sim.metalhostd). The preflight heals both
   `device-a64/LaunchDaemons` and `device-a64/LaunchDaemons-staged`.
3. **Darling payload:** preflight heals `kwbox`,
   `darling-x86sim/bin/darling`, `darpath`, `device-a64/sim.env`, and the full
   `darling-x86sim/libexec`/`share` tree.
4. **Display wait:** `scripts/run-live-node.mjs` now greps both
   `/dev/shm/com.apple.backboardd.log` and
   `/work/device-a64/data/var/log/com.apple.backboardd.log`. The second is the
   real staged backboardd stdout path.
5. **One-shot loader:** `/bin/loadspringboard` is staged via a tmpfs `/bin`
   bind (real `launchctl` + helper). It waits for the display, sleeps 30 s,
   loads the staged SpringBoard plist, and writes `.springboard-loaded`.
   It works as a waiter; its `launchctl load` did not produce a SpringBoard
   process in run-151.

## What not to do

- Do not overwrite `mallocshim.dylib`, `dserver`, or `darlingserver` while a
  VM is live: the 9p mmap will SIGBUS. Stop the run first.
- Do not start SpringBoard before the display. The display flag is the
  barrier; starting early reproduces the `[matchDisplays count] > 0` /
  `UI locked during boot` failures.
- Do not re-enable `SIMUWEB_MINIMAL_SCENE` or the icon-model no-op. Both were
  proven unsafe (`UI locked during boot unexpectedly`, SIGSEGV/tagged-pointer
  crashes). The icon-model skip is off.
- Do not rely on `WatchPaths` on `/dev/shm/display-ready`: it never fires in
  this launchd_sim (run-148/149/150 all show only `launching: interval`).
- Do not use `LIVE_CPUS>1` for the full stack; 1 vCPU is the only stable mode.
  `LIVE_MEM>4096` fails because the unkernel is WASM32; 4 GiB is the ceiling.
- Do not use a pruned `WORK` tree. If `x86sim-payload` is ~280 KB or
  `SimFramebuffer.framework` is empty, the display will not come up; let the
  preflight heal it.
- Do not trust `launchctl load` exit 0 in the helper as proof that SpringBoard
  is running. Verify with `pgrep`/`launchctl print` and only then write the
  done flag.

## Immediate next steps

### Recommended: restore the known 600 s loader and test TBI

Run-150's 600 s `/bin/launchctl load` job did start SpringBoard (PID 4622)
with the display. Use that path to isolate the `LIVE_TRACE_FAULTS=0` change.

Revert the live and seed `com.simuweb.loadspringboard.plist` to:

```sh
P=/tmp/opencode/simuweb-full.5/device-a64/LaunchDaemons/com.simuweb.loadspringboard.plist
plutil -replace ProgramArguments -json '["/bin/launchctl","load","/Volumes/SystemRoot/work/device-a64/LaunchDaemons-staged/com.apple.SpringBoard.plist"]' "$P"
plutil -replace RunAtLoad -bool false "$P"
plutil -replace StartInterval -integer 600 "$P"
plutil -remove WatchPaths "$P" 2>/dev/null || true
plutil -insert WatchPaths -json '["/dev/shm/display-ready"]' "$P"
```

Do the same for
`/Users/alex/Development/SimuWeb/.simuweb-x86/unkernel/device-a64/LaunchDaemons/com.simuweb.loadspringboard.plist`.

Then:

```sh
cd /Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
cp run-151.sh run-152.sh
sed -i '' 's/run-151/run-152/g' run-152.sh
grep -n 'LIVE_TRACE_FAULTS' run-152.sh      # must be 0
rm -f run-152.log run-152.out
bash run-152.sh
```

At ~10 min (guest time) check:

```sh
W=/tmp/opencode/simuweb-full.5
tail -5 "$W/sb-snap/progress"
grep -n "simfb: display" "$W/device-a64/data/var/log/com.apple.backboardd.log" | tail -3
ls -l "$W/simfb.ring"
ls -l "$W"/springboard.stderr.*.log 2>/dev/null
grep -c "MALLOCSHIM-TBI-EMU" "$W"/springboard.stderr.*.log 2>/dev/null
grep -c "signal 11\|MALLOCSHIM-CRASH" "$W"/springboard.stderr.*.log 2>/dev/null
```

Expected: a SpringBoard PID; `MALLOCSHIM-TBI-EMU` lines instead of a
repeating `signal 11` loop; then the Home Screen/icon-model workload.

### If you want to keep the one-shot loader

Edit `port/loadspringboard/loadspringboard.c` after `launchctl load`:

```c
// after waitpid/launchctl load:
system("/bin/launchctl start com.apple.SpringBoard");
// or posix_spawn launchctl with "start", "com.apple.SpringBoard"
// then poll for a SpringBoard process; only write the done flag if running.
```

Build the arm64 simulator helper (it is a Darwin arm64 Mach-O, 34 KB):

```sh
xcrun clang -target arm64-apple-ios27.2-simulator \
  -isysroot "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  -O2 -o port/loadspringboard/loadspringboard \
  port/loadspringboard/loadspringboard.c
```

The preflight copies `port/loadspringboard/loadspringboard` to
`WORK/loadspringboard`; `cmMount` stages it with the real `launchctl` into
the tmpfs `/runtime/bin` and binds that over `/runtime/bin`.

### Then the Home Screen

Once SpringBoard starts and the TBI loop is gone, the remaining cost is the
Home Screen/icon model (CoreServicesStore/UTI enumeration). The earlier
attempts showed the Home Screen controller running past the 5400 s budget.
Do not re-enable the unsafe minimal-scene/icon-model hooks. Prefer reducing
the installed-app workload or targeted, gated swizzles with a clear abort
path. Record every run in `experiments/2026-12-07-cm-crash/README.md`.

## Run configuration (run-151/152)

`run-151.sh` is the current reference. Key exports:

```sh
LIVE_WORK=/tmp/opencode/simuweb-full.5
LIVE_CPUS=1
LIVE_MEM=4096
LIVE_LS_TMPFS=1
LIVE_SECS=5400                 # guest seconds; ~2 h wall
LIVE_DISPLAY_WAIT_SECS=600
LIVE_HOLD=0
LIVE_WATCH=1
LIVE_WATCH_SECS=15
LIVE_DIAG=0
LIVE_TRACE_FAULTS=0            # run-151; run-150 used 1
LIVE_DSERVER_LOG=""
LIVE_DSERVER_LEVEL=Error
LIVE_MTLVK_SERVER=1
LIVE_STAGE_GPUCOMPILER=1
LIVE_CONSOLE=/dev/shm/live-console.log
LIVE_CACHE_IMG=$REPO/.simuweb-x86/unkernel/cache.img
LIVE_LOG=$EXP/run-151.log
```

Guest time runs at ~0.5–0.7× wall. The harness hard timeout is ~8500 s; a
5400 s guest run uses most of it. Always use fresh `simfb.ring` and logs.

## Historical run results that matter

- **run-144:** cover sheet enabled after the display exists; lock screen loads
  normally, no `UI locked during boot`; Home Screen init is the long pole.
- **run-147:** both-class `setIconModel:` no-op caused a SIGSEGV; icon-model
  skip is off and unsafe.
- **run-148:** invalid for WatchPaths because the display never appeared;
  the live tree had lost backboardd and most staged launchd jobs.
- **run-149:** launchd jobs restored, but `x86sim-payload` was 280 KB and
  `SimFramebuffer` was missing; still no display. SpringBoard was started by
  the 600 s fallback and entered the Swift/TBI loop.
- **run-150:** full `x86sim-payload` restored → **display works**. WatchPaths
  still 0 fired; SpringBoard PID 4622 started at the 600 s fallback, stayed in
  the `pc=0x1c1821770` tagged-pointer loop with `DSERVER_TRACE_FAULTS=1`, no
  ring.
- **run-151:** one-shot helper `/bin/loadspringboard` staged in `/runtime/bin`;
  `LIVE_TRACE_FAULTS=0`; helper waited and `launchctl exited 0`, but no
  SpringBoard process appeared; helper wrote `.springboard-loaded` and idled
  on the done flag. No ring.

## Cleanup / disk

2026-12-13 cleanup removed the iPhone 12,1 firmware extract (14 GB `nvme.1`),
the 45 GB `provision.qcow2`, the 55 GB multicore x86Sim image, the v64/v86
probe trees, old x86Sim AppImages, and the paused native QEMU Debian
images/work trees. Kept the verified 55 GB `ios-simulator-27.2-slim.qcow2`,
the current `x86sim-0.7.5`, the seed, and the 71 GB
`ios-simulator-27.2.qcow2` base (optional to remove). **98 GiB free.**

## Useful files

- `scripts/run-live-node.mjs` — VM boot, preflight healing, tmpfs mounts,
  display wait, dserver trace switch, mtlvk startup.
- `scripts/run-live-node.sh` — run wrapper.
- `experiments/2026-12-07-cm-crash/run-148.sh` … `run-151.sh` — exact runs.
- `port/mallocshim/mallocshim.c` — malloc/TBI/BRK shims, crash handler,
  `tbi_emulate`, icon-soft path.
- `port/syncxpc/skip-orb-prewarm.m` — SpringBoard swizzles (orb, cover sheet,
  NC, aperture, icon model, BB section, minimal scene).
- `port/loadspringboard/loadspringboard.c` and binary — one-shot display
  waiter/loader.
- `port/loader/loader.c` — loads the diagnostic/swizzle dylibs.
- `experiments/2026-12-07-cm-crash/README.md` — detailed chronology.
- `docs/HANDOVER_NEXT_LLM.md` — long prior handover.
