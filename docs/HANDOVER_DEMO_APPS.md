# Demo-app runner branch (2026-12-20)

New goal: run real simulator `.app` bundles (demo Xcode-style apps) with real
UIKit/SwiftUI lifecycle, animations and Metal, alongside the existing live
Settings controller (not removed).

## Tools
- `scripts/demo-app-runner.mjs --app path/to/App.app [--name Name] [--timeout-sec N] [--no-viewer]`
  Restores `/tmp/opencode/warm-home-snapshot.snap`, patches RunningBoard,
  injects `swprobe24.dylib`, bind-mounts the demo app's executable over
  `/runtime/Applications/Preferences.app/Preferences` inside launchd_sim's
  mount namespace (runtime read-only mount is untouched), taps the Settings
  icon, starts guest guards, waits for appshim `app-focus`/`app-ready`/
  `app-frame.png`, and serves the viewer on :5190 with `appName` from the state
  file. This gives the app real SpringBoard/FrontBoard scene lifecycle and the
  snapshot's Metal stack (`metalhostd` + `mtlvk` on Mesa llvmpipe).
- `scripts/build-demo-apps.sh` builds `artifacts/demo-apps/{UIKitDemo,MetalDemo,SwiftUIDemo}.app`
  from `test/fixtures/demo-{uikit,metal,swiftui}/`.
- Existing `test/fixtures/xcode-sample/XcodeSample.app` also runs.

## Verified runs (real frames in `artifacts/demo-*.png`)
- XcodeSample: launch 65.8 s, `Hello from Xcode sample` frame (31 KB @1.5x, render 422 ms).
- UIKitDemo: launch 73.8 s; touch "Tap +1" → count=1 frame update ~1.8 s; animated
  nav push to second page ~12.7 s (CA/software GPU transition).
- SwiftUIDemo: launch 77.0 s; real SwiftUI App/WindowGroup; tap Increment →
  Count: 1 frame change 3.6 s.
- MetalDemo: `MTLCreateSystemDefaultDevice()` → `Apple iOS simulator GPU`
  (1312 ms); 64×64 offscreen render pass clears completed 552/221/326 ms,
  status=4, readback pixel `26 bf f2 ff` correct; displayed via UIKit.

## Metal status
Metal is NOT absent in the restored snapshot: `Metal.framework` override +
`metalhostd` (vkmtl) + `mtlvk` (metal2vulkan → Vulkan on Mesa lavapipe/llvmpipe)
are running. It is software-rendered on 1 vCPU: small offscreen passes ~0.2–0.6 s;
full-screen CoreAnimation frames (1206×2622, Vfx/Xc functions) take 5–50 s in
`/work/gpu/a64/mtlvk.log`, which is what makes UIKit/SwiftUI animated transitions
slow. Direct cold-boot fixtures used `X86SIM_METAL=0`; the snapshot runner keeps
Metal enabled. Next Metal work: reduce full-screen CA cost (lower surface scale,
avoid redundant compositor frames), test CAMetalLayer/MTKView/shaders, and
evaluate host-GPU forwarding for real acceleration.

## Direct-launch lifecycle status
Direct `darling shell /bin/bash /work/run-demo-direct.sh` in a restored snapshot
still stalls inside `UIApplicationMain` before `didFinishLaunching` (1 thread,
~7 MB RSS, never maps runtime frameworks; logs only mldr load lines). This is the
lifecycle-shim target: synthesize/bypass FrontBoard scene/bootstrap services so
an app can launch without occupying the Preferences slot. The current runner
uses the proven SpringBoard slot as a bootstrap.

## Instant-click pass (appshim v19.4 + viewer v3)
- Removed viewer "touch sent · waiting for frame… / app is still redrawing…"
  meta override and toast. Pending taps only record latency; meta reports
  `tap→frame X.Xs` when the new frame paints.
- Added instant local click feedback: a `.tap-ripple` ring spawns on pointerdown
  at the click point (independent of app round-trip).
- appshim capture: delay 550→30 ms, capture scale 1.5→1.0x, removed the 900 ms
  late CAPSETTLE reschedule; viewer /appframe poll 150→50 ms.
- Measured UIKitDemo "Tap +1": ripple immediate on pointerdown, canvas updated
  in **696 ms** (was ~1.8 s; app-side capture write render=100 ms png=70 ms).
  Heavy CoreAnimation transitions (animated nav push) remain slow due to
  software-GPU CA commits (~12 s), unchanged.

## Push-page perf diagnosis (2026-12-20)
- UIKitDemo animated push measured 11.25 s before quiesce, 5.27 s after
  SIGSTOP-ing crash-looping nonessential daemons (`scripts/live-guest/quiesce.sh`:
  iconservicesagent/Spotlight/loadspringboard/WidgetRenderer/profiled/etc).
  Instantaneous guest CPU during push: darlingserver 40-80% (also ~45% idle
  busy-spin in `epoll_pwait`), Preferences 12-49%, SpringBoard 5-30%,
  **mtlvk 0% / metalhostd 0%** -> for this UIKit push the bottleneck is CPU
  starvation + darlingserver/CA, not a Metal command buffer.
- MetalDemo proves Metal device + offscreen passes work (Apple iOS simulator
  GPU, 3 clears 552/221/326 ms). mtlvk/llvmpipe full-screen CA frames (5-50 s)
  are a separate bottleneck for SpringBoard/home compositor.
- Main levers to fix Metal/push: (1) quiesce crash-loop daemons, (2) fix
  darlingserver ~45% idle spin (epoll fd always readable), (3) multi-vCPU
  (snapshot is cpus=1; Deno spawnNodeCpu still needs module-Worker patch; cold
  snapshot with 4 vCPUs), (4) host-GPU forwarding / lower CA surface scale,
  (5) tune mtlvk knobs (MTLVK_VRAM_TARGETS copyback, pipeline cache).

## SMP / darlingserver / LDAPR perf pass (2026-12-20)

The demo runner and live controller now default to the **4-vCPU SMP stack**:
- Work tree `/tmp/opencode/simuweb-smp4`, final warm snapshot
  `/tmp/opencode/warm-home-snapshot-smp4v15.snap`, cache image
  `/tmp/opencode/cache-smp4v15.img` (+ `.kwsnap`), `LIVE_CPUS=4`. v11–v14
  snapshots/caches remain in `/tmp/opencode` as history/fallback.
- `/tmp/opencode/simuweb-full.71` + `/tmp/opencode/warm-home-snapshot.snap` +
  `/tmp/opencode/cache-patched.img` remain the untouched 1-vCPU fallback.
- `public/unkernel/_chunks/node.mjs` spawns SMP CPU workers as module workers
  on Deno (`smp: Brought up 1 node, 4 CPUs`).

Root causes and fixes:
1. **LDAPR SIGILL trap storms through darlingserver**: kwemu lacks ARMv8.3
   LDAPR, so hot shared-cache / runtime code trapped signal handlers +
   `interrupt_enter/exit` + `thread_self_trap` forever.
   - All 77,336 LDAPR words in the dyld shared cache executables were patched
     to LDAR in `cache-smp4.img` (`/tmp/opencode/ldapr-patchlist.txt`,
     `/tmp/opencode/applycache`).
   - Non-cache runtime binaries also contain LDAPR (dyld_sim, RunningBoard,
     MTLCompiler/libLLVM/GPUCompiler, etc.). `fixldapr2` reads
     `/work/ldapr-sites.txt` (Mach-O instruction-section sites generated from
     RuntimeRoot) and patches exact live mappings to LDAR without scanning
     literals/data. The v3 snapshot includes one `fixldapr2 --daemon` that
     patches newly spawned mldr processes (MTLCompilerService, apps, respawns).
     Note: `fixldapr` (naive full-segment scanner) is intentionally disabled as
     `fixldapr-naive.disabled`; do not use it (it can patch literal pools and
     crash SpringBoard).
2. **Guest watchdog killed crash-loop daemons, causing endless launchd
   respawns.** `scripts/live-guest/quiesce.sh` and `watchdog.sh` now SIGSTOP
   (never kill) nonessential crash-loop daemons and leave
   `MTLCompilerService` alive for Metal. `CLEANUP_CMD` in the runner/controller
   also quiesces inside the cleanup shell.
3. **500 ms pump timer**: the swprobe injector overwrites `home_commit_tick` at
   `0xc36002c00` with a one-shot dlopen trampoline. Both scripts now replace it
   with `ret` after `P24 ready` (`STOP_HOME_TICK_PERL`) so the timer is a
   no-op instead of repeatedly dlopening/calling CA flush.
4. **`mallocshim.dylib` poll interval** patched from 250 µs to 10 ms at file
   offset `0x1c58` (still configures Metal workqueues).
5. **Rebuilt `mtlvk`** from the current x86sim source (parallel mirror
   copy-back, pipeline finisher threads, updated metal2vulkan sync); verified
   with `--list-gpus` and `selftest` in guest and in use by the snapshot.
   `start-mtlvk` exports `GALLIVM_PERF=nopt` (the correct Mesa variable; the
   earlier `GALLIVM_DEBUG=nopt` was a no-op). Even with nopt, the first
   full-screen home-final glass pipeline compile takes ~140 s, so the v15
   cold-boot watcher freezes SpringBoard briefly while mtlvk drains the queued
   command buffers, then resumes SpringBoard just before saving. The compiled
   llvmpipe shader cache is baked into the snapshot: restoring v15 shows no
   140–160 s compile stall and app-open frames complete in ~1–5 s.
6. **SpringBoard periodic loadspringboard helper**: the staged
   `com.simuweb.loadspringboard.plist` had `RunAtLoad=false` + `StartInterval=120`,
   so launchd ran `/bin/loadspringboard` (launchctl load/start SpringBoard) every
   2 minutes in live sessions, causing heavy CPU/memory churn and eventually
   losing kwtty. Both `com.simuweb.loadspringboard.plist` and
   `com.simuweb.loaduser.plist` now use `RunAtLoad=true` with no
   `StartInterval` (one-shot at boot). Cold-boot SpringBoard startup moved
   earlier as a result (~7–8 min to timer started total).
7. **Sleepd NSXPC retry loop**: SpringBoard created ~57 NSXPC connections/s to
   the absent `com.apple.sleepd.sleepserver` on the display-link tick, flooding
   darlingserver/logd and writing multi-MB stderr logs. `port/syncxpc/nsxpc-log.m`
   now stubs that service (`initWithMachServiceName`, `resume`/`suspend`/
   `invalidate`, sync/async proxies), rate-limits hot-path logging per
   `(kind, service)` to 3 lines, and logs a one-time backtrace. Work nm
   `nsxpc-log.dylib` rebuilt/deployed; no sleepd calls appear after restore.
8. **Home → reopen touch injection**: appshim now clears cached
   `_eventFetcher`/`_contextId` in `mark_ready` so touches still reach the app
   after the window scene is backgrounded and reactivated. Touch captures use
   0.75× default (`302×656`) instead of 1.0×, cutting push/pop/tap latency
   roughly in half; settled text remains legible in the viewer.
   `scripts/run-live-node.mjs` also supports saving a snapshot from a restored
   VM (`LIVE_SNAPSHOT_SAVE` + trigger); note the host touch-bridge liveness
   probe must be disabled (`LIVE_GUEST_WATCH=0`) while saving so no vsock
   packet is in flight.
6. **Runner/controller portability**: dynamic PIDs for SpringBoard,
   RunningBoard, launchd_sim and cleanup; SIGSTOP-stop guest scripts; stale
   `do-home-*` flags removed on prep; springboard stderr logs truncated (not
   unlinked, preserving the snapshot fd inode); dylibs stay as existing work
   tree copies.

Measured on the final v15 4-vCPU warm snapshot (UIKitTime, 2× display, appshim 0.75× capture):
- Restore `RESTORE_READY` **6.7 s**, probe ready **5.2 s**; full app launch
  tap → ready **24–29 s** (cold process spawn + dyld/UIKit before appshim
  starts ~25 s; tap → ready after Home → reopen **~2.5 s** because the app
  process resumes). No 140–160 s shader compile on restore; mtlvk logs only
  normal 1–5 s frames during app opening.
- Idle CPU after app focus: **~4–9% of 4 vCPUs** (darlingserver ~6–10% of one
  core; fixldapr2 daemon ~2–7% of one core once past new-process startup;
  SpringBoard ~2% of one core). MemAvailable **~1.25 GB** after restore/
  cleanup and **~0.85–0.90 GB** after app launch/push/pop; no OOM pressure.
- Tap "Tap +1" → frame **~0.2–0.3 s**. Warmed animated push/pop
  **0.74–0.92 s** (first push in a fresh app process ~1.8 s while UIKit
  lazily sets up the transition; capture render ~100–380 ms + png ~40–60 ms
  included). Viewer canvas uses the 302×656 capture and scales with the
  device pixel ratio.
- Home button returns to home; SpringBoard home-resume animations take
  ~25–35 s to settle on software GPU (memory settles ~450–520 MB available),
  then idle CPU returns to ~4–8% and Home → reopen resumes the app in ~2.5 s
  with in-app touches working again.
- Previous v3 measurements (49 s launch / 0.475 s tap / 3.5–5.2 s push) are
  superseded by v15. Remaining known cold costs: initial app process startup
  (~25 s before appshim loads), first nav push per app process (~1.8 s), and
  SpringBoard's home-resume settle animation after Home.

Stability caveat: the v2/v3 snapshots were captured from a hot cold-boot run
with tight guest RAM (~0.9-1.4 GB available; 3.5+ GB anon/shmem pinned).
Raw restores without guest memguard eventually hit 9p order-8 allocation
failures and lose kwtty after some minutes; start a fresh restore for longer
tests. Experiments killing/restarting `backboardd` + `metalhostd` to free GPU
buffers (v4/v5 snapshots) did reduce snapshot size by ~0.7 GB but the respawned
backboardd never reconnected HID/scene to SpringBoard, so those snapshots were
discarded. Do not kill backboardd/metalhostd on a running snapshot, and keep
`skip-orb-prewarm.dylib` original for cold boots (runtime injection handles
stopping the pump timer).
