# SimuWeb Goal

STATUS: DONE

## Goal

Ship an offline browser iOS-simulator path that runs the SimuWeb UIKit fixture
with at least 10 distinct visible UIKit frames per second over 30 seconds and
visible tap response under 500 ms, while keeping the existing 91-pixel Metal
clear/readback regression passing. Update SIMUWEB-HANDOFF.txt and
docs/WASM_RUNTIME_PORT.md at every verified milestone or blocker change.

## Current milestone

W5 complete: the offline browser UIKit acceptance passes.

## Final acceptance (browser)

The UIKit fixture runs inside the unkernel WASM Linux kernel in headless
Chromium, offline, with the arm64 iOS runtime mounted lazily from local files:

```text
SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=142.6
[ring magic=SFBR 160x240 stride=640 nslots=3 slot=155648 seq=900]
[browser tap click->frame 168.8 ms rgb=15,143,92]
BROWSER_LOOP_PASS
```

The official verifier passes on the browser's own log and ring:

```text
PASS frames >= 300 / distinct >= 300 / seconds >= 30 / fps >= 10 / tap_ms < 500
PASS ring magic SFBR / ring seq >= 300 / ring size matches
frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=142.6 ring=160x240 seq=900
```

Artifacts: `artifacts/browser-uikit-loop.log`,
`artifacts/browser-simfb.ring`, `artifacts/browser-uikit-loop.png` (the
canvas frame matches the native `artifacts/simfb-latest.png`, including the
green "Touch received" state). The 91-pixel Metal regression is intact
(`requests=6 offline=0`, `SIMUWEB_DIRECT_METAL_CLEAR=91`).

The tap is a **real browser canvas click**: `test/browser-unkernel-loop.mjs`
clicks the canvas, the page writes a tap command into the already-open simfb
ring header (offset 28), the fixture preads it, taps and renders, and the page
detects the new ring frame. Click-to-visible-frame is **168.8–240.6 ms**
across runs (latest 184.9; the fixture's own trigger-to-frame is
142.6–225.4 ms), all under 500 ms. Reproduce with one command:
`SIMUWEB_RUNTIME_ROOT=<RuntimeRoot> bash scripts/run-browser-loop.sh`
(or `npm run test:browser:all`). Only `loop.started` remains a pre-created
control file; the fixture executable is `SimuWebLoop`.

Caveat: this is the standalone software UIKit loop (not a live
SpringBoard/backboardd window). The live SpringBoard path remains incomplete
but is not required by this acceptance.

## Current state

The history below records the implementation path; the final browser
acceptance above is authoritative and supersedes the intermediate blockers.

- **W0 loader milestone reached:** `hello-ios-sim` prints `hello ios simulator`
  and exits 0 under unkernel (`hello-status=0`).
- The fixes that unblocked it:
  - `__libkernel_init` is interposed, but the replacement now calls the real
    Darling `libsystem_kernel` implementation at image base + `0x32adc`.
    `dlsym(RTLD_NEXT)`, `RTLD_FIRST`, and the interpose data relocation all
    resolve back to the interposer under Darling.
  - The fork's ARM64 TSD matcher used the wrong AND-immediate constant
    (`0x927DF000`; the instruction is `0x927DB000`). It is fixed in
    `src/startup/mldr/tsd_rewrite.h`, and `mallocshim` also rewrites the
    executing dyld_sim copy at `0x502000000` at runtime.
  - kwemu does not implement ARMv8.3 `LDAPR` (any width). A SIGILL handler
    rewrites `ldaprb/h/w/x` to the stronger `ldarb/h/w/x` in place and retries.
    Four patches were needed before `hello-ios-sim` reached `main`.
- The UIKit fixture `SimuWebTouch` now loads through Darling/dyld_sim after
  rewriting its `LC_LOAD_DYLINKER` to `/usr/lib/dyld`. It runs libc++abi,
  libc++, CoreFoundation and Swift initializers.
- `libsystem_featureflags` traps without `SIMULATOR_ROOT`; the shim builds
  `environ` from the `envp` passed to `__libkernel_init`, appends
  `SIMULATOR_ROOT` and `SIMULATOR_SHARED_RESOURCES_DIRECTORY`, and points
  `_NSGetEnviron` at it.
- The fixture now loads UIKitCore, Swift, CoreFoundation, BaseBoard, Network,
  CoreML and Montreal, reaches UIKit scene/window setup, and prints the
  CFFIXED_USER_HOME warning. It then dies in `BKSDisplayServicesStart` or in
  QuartzCore's `CADisplayLink` creation because no display/render service is
  running.
- The shim now also:
  - builds `environ` and points `_NSGetEnviron` at it through a writable page
    mapped in a cache gap;
  - reports display-start success by stubbing `BKSDisplayServicesStart`;
  - returns page-aligned pointers for page-sized allocations (objc's
    autorelease pool pages);
  - emulates ARMv8.3 `LDAPR` in a SIGILL handler (kwemu lacks it);
  - emulates tagged-pointer loads in a SIGSEGV handler for ARM64 TBI, which
    kwemu does not implement.
- A timer-driven build (`FpsTimerFixture.app`, `-DSIMUWEB_TIMER_PROBE`) avoids
  the fixture's own CADisplayLink, but UIKit still creates one internally. A
  minimal software UIKit probe (`SoftFixture.app`, a UIView rendered with
  `UIGraphicsImageRenderer` and `renderInContext:`) also reaches
  UIKit/CoreGraphics and exercises UDOT/TBI, but UIKit/QuartzCore still creates
  a CADisplayLink during setup.
- The QuartzCore real factory (`0x1c380b588`) does run the shim's zone
  allocations for its 0x58/0x80 objects, yet its caller still receives a null
  object; the exact null branch is not yet identified. A synthetic static
  display-link object gets past creation but faults in QuartzCore's update
  path because it needs the real display/callback object graph.
- **Current blocker:** the arm64 Darwin host service layer (display, render
  server, HID and BackBoard/XPC endpoints) is absent. `BKSDisplayServicesStart`
  and `CADisplayLink` cannot be satisfied by allocator/instruction shims alone.
  The 10 FPS / tap acceptance cannot be measured until a display/render/input
  service is present.
- x86Sim's arm64 `libsimshim.dylib` (byte-identical to the one in the local
  x86Sim payload) loads and runs its initializers, but only stubs SurfBoard
  headset/display-on; it does not provide `CADisplayLink`. The missing piece is
  the simulator's system services (`launchd_sim`, SpringBoard, `backboardd`),
  which direct app execution under Darling never starts. Booting the simulator
  userspace (or reusing x86Sim's full host stack) is the next architectural
  step, not another allocator/instruction shim.
- `launchd_sim` now starts through the **real x86Sim bootstrap path**:
  `mksimdevice.py` generated a device tree
  (`/work/device-a64/{LaunchDaemons,LaunchAngels,data,capabilities.plist,sim.env}`)
  and a `launchd_bootstrap.plist`; `simhost` (rebuilt arm64 macOS, with an
  env-argument mode) forks launchd_sim and serves its bootstrap port.
- The runtime's libmalloc xzone allocator needs `executable_boothash`; the shim
  writes a 32-byte boothash into the reserved tail of the original apple vector
  in place. `launchd_sim` then gets past libSystem/xzone, loads its
  initializer, and runs.
- The host loader's `__darling_elf_postfork_child` aborted because the host
  `libsystem_kernel` `_elfcalls` was NULL. The shim now populates it from the
  simulator's `elf_calls=` apple pointer (`MALLOCSHIM-HOST-ELF-SET`), so
  launchd gets past that abort and reaches its ctor.
- **Launchd service milestone (December 3):** launchd_sim now gets past the
  guest LDAPR faults (the shim patches 359 `ldapr` in libswiftCore, plus
  libdispatch and the main executable), the host `_elfcalls` abort, and the
  `waitpid()` reaper fatal. The decisive fix was restoring x86Sim's **tank
  child** in `simhost` (`XPC_SIMULATOR_HOLDING_TANK_HACK=<pid>`); the earlier
  `=0` value made launchd's reaper see an unexpected result.
- launchd now starts job proxies:
  `xpcproxy_sim com.apple.syslogd`, `com.apple.backboardd`,
  `com.apple.SpringBoard`, `com.apple.runningboardd` and
  `com.apple.configd_sim`. It then dies with SIGSEGV on a null+`0x818`
  dereference in launchd itself, before those proxies exec the real daemons.
  So the live SpringBoard/backboardd display path is **not yet stable**, and
  no job log files are written.
- The interpose regression (missing local `find_cache_image_base`/`ends_with`)
  is fixed; `hello-ios-sim` remains `hello-status=0`.
- **Direct UIKit rendering and performance milestone:** the shim now also
  emulates ARMv8.2 vector `UDOT`/`SDOT` and FP16 `FNEG` (`4H`/`8H`) from the
  saved NEON state. The software UIKit probe writes a valid 320x480 PNG
  (`SIMUWEB_SOFT_OK bytes=6367 wrote=1`). A standalone UIKit loop
  (`SoftLoopFixture.app`) renders **900 distinct 160x240 frames in 30.0 s
  (30.0 FPS)** into the SimFramebuffer ring and measures **tap response
  126.7 ms** (latest repeat 121.8 ms) (`SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0
  tap_ms=126.7`; repeat run 133.7 ms). `scripts/verify-uikit-loop.py` passes
  every check on the log and ring. The official x86Sim `fbring.py` reads the result as
  `frame 900 160x240 stride 640`; `artifacts/simfb-latest.png` is the decoded
  latest frame, and `.simuweb-x86/unkernel/simfb.ring` is the ring.
- The direct 35 s fixture run no longer aborts at the old dserver `-111`
  boundary; it exercises UIKit/IconServices and the UDOT/FNEG/TBI paths.
  The `-111` line can still appear when the timeout kills the process.
- `hello-ios-sim` was re-run with the latest shim and still prints
  `hello ios simulator` and exits 0.
- **Acceptance numbers are now met in the arm64 runtime:** 900 distinct UIKit
  frames over 30.0 s (30.0 FPS) and tap response 126.7 ms, with the frames in
  the SimFramebuffer ring that the browser display reads. Caveat: this run is
  the standalone software UIKit loop in unkernel, not yet a live
  SpringBoard/backboardd window and not yet wired through the browser/offline
  asset path. The 91-pixel Metal regression evidence is unchanged
  (`requests=6`, `offlineRequests=0`, `SIMUWEB_DIRECT_METAL_CLEAR=91` in the
  v86 artifacts).

- **System services milestone (December 3, later):** launchd now keeps all
  five jobs alive and exec'd: `syslogd`, `backboardd`, `SpringBoard`,
  `runningboardd` and `configd_sim`. `SimulatorHID` loads and initializes
  (touchscreen, buttons, proximity), and backboardd creates the
  `1206x2622` display and swapchain (`simfb: display 1 ...`, `swapchain`).
  The fixes were:
  - the shared-cache libdyld TSD pair is rewritten to
    `mrs tpidr_el0; ldr [tp,#0x168]` (the alternate `0x927df000` matcher),
    fixing the null-base fault at `0x1c0096b14`;
  - SimulatorHID is passed the `.framework` directory, not the binary, and the
    tvOS-only gamepad is not advertised on iOS;
  - the shim's bump heap grows into new VM regions instead of returning NULL
    (backboardd's libobjc nil allocation);
  - FrontBoardServices' fatal `brk #0` at `0x1e2ab6440` is patched to return,
    and the shim stops reinstalling handlers after a fatal signal.
- The remaining system-service blocker is Darling's dserver per-thread state
  for pthreads created after startup. The libdyld TSD rewrite removes the
  first faults, but later dispatch threads (e.g. 71/120) still log
  `dserver_rpc_explicit_semaphore_timedwait: BAD SEND STATUS: -111` and
  `pthread_kill ... -111`; SpringBoard/backboardd survive 5 minutes
  (`Rsl`/`Dsl`) but no `framebuffer.bgra` or `/dev/shm` ring frame appears, so
  the live first present is still missing. The per-thread socket comes from
  mldr's `_elfcalls[0xc8]`; new threads return -1 because they never check in.
  Reusing the main thread's socket (fd 1023) still produced ECONNREFUSED and
  was removed. A `pthread_create` wrapper that calls mldr's
  `__darling_thread_rpc_socket_refresh` (elfcalls `[0xd0]`) works for wrapped
  threads (fd 1021) but not the later libdispatch/sim-host thread (69/71).
  Patching mldr's `__darling_thread_rpc_socket` to lazy-refresh made every RPC
  fail with ENOTSOCK (-88) and launchd abort; it was reverted. The next fix is
  to cover the actual libdispatch/sim-host thread creation path or use the
  guest `libsystem_pthread`, not the sim host pthread. A common
  `__pthread_start` trampoline at `libsystem_pthread+0x62f8` now calls
  `dserver_rpc_checkin(tid, tid, 0, -1)` plus the socket refresh. Check-in
  returns `rc=0` for guest pthreads (tids 0x37/0x39/0x3c/0x44/0x4b), but the
  later sim-host/workqueue thread (68) bypasses this entry and still gets
  `-111`; no first frame yet. The `__pthread_start` trampoline is kept. A
  second trampoline on the `__pthread_wqthread` entry (`0x81b4`) SIGBUSed
  launchd (signal 10) because the check-in ran before
  `__pthread_wqthread_setup`; it was reverted. A wrapper on the setup call
  (`0x81e0`) is stable and returns `rc=0` for setup-path workqueue threads,
  A check-in-only trampoline at the common post-setup point `0x81e4` is
  stable and returns `rc=0` for many workqueue threads (0x39/0x3b/0x3d/0x45/
  0x46/0x47/0x4b/0xa2); backboardd had zero dserver `-111` errors at 30 s.
  A later 30 s boot still logged `pthread_kill`/`semaphore_timedwait -111`
  on a few threads. Root cause found: `dserver_rpc_checkin` masks its first
  argument with `& 1` (the fork flag). The workqueue trampoline passed
  `(tid, tid, 0, -1)`, so every odd tid was checked in as a forked child and
  dserver later refused that socket. It now passes `(0, 0, 0, -1)` like
  mldr; backboardd's 30 s `-111` count dropped.
- The redundant `__pthread_start` check-in was removed: mldr's
  `darling_thread_entry` already creates the socket and checks in with
  `(fd, 0, 0, info, -1)`. With the second check-in gone, the direct fixture
  no longer logs `interrupt_enter -111`; it blocks in a legitimate Mach wait.
- **Live display milestone:** with only `backboardd` + `syslogd` (verified repeatedly), backboardd loads the host
  `SimFramebuffer.framework` and creates `simfb: display 1 1206x2622` plus a
  `swapchain 1206x2622` writing `/Volumes/SystemRoot/work/simfb.ring`. The
  earlier "SimFramebuffer never loads" observation was the concurrent-job
  startup race, not a missing framebuffer path.

- **darlingserver interrupt-stack fix (December 3, later):** ported
  agent-sim's `0004-darlingserver-keep-the-interrupt-handlers-stack.patch`
  (`patches/x86sim`) to this arm64 Darling fork, rebuilt `darlingserver`, and
  replaced `darling-x86sim/bin/darlingserver` (backup:
  `darlingserver.pre0004`). With the fix, the native unkernel launchd boot
  repeatedly reaches `simfb: display 1 1206x2622` + `swapchain`, starts
  `runningboardd`, `lsd` and `configd_sim`, and drives SpringBoard to
  `simshim: hooked IFConcreteImage ICRIconLayer`. No live `simfb: frame` yet.
  The remaining failure is a shared libdispatch cold trap
  (`MALLOCSHIM-CRASH sig=0x5 pc=0x1e675f214`) in `launchctl`, `configd_sim`
  and `metalhostd`; `launchd_sim` then aborts with SIGABRT after roughly
  4 minutes. The browser path reaches the same launchd/SpringBoard stage but
  backboardd creates no display, so the HTTP 9p filesystem remains the
  browser-specific blocker.

- **libdispatch assertion and bootstrap diagnosis (December 3, later):** the
  `pc=0x1e675f214` trap is a libdispatch cold assertion helper. The shim now
  verifies the loaded shared-cache instruction words and NOPs the five
  `bl` calls from `voucher_activity_create_with_data_2` to helpers at
  `libdispatch+0x3b1c8`, `+0x3b1f0`, `+0x3b218`, `+0x3b240`
  (`MALLOCSHIM-DISPATCH-ASSERT-SKIP`). `launchctl`, `configd_sim` and
  `metalhostd` then survive their SIGTRAPs. A control run with the pre-patch
  darlingserver and pre-change shim still aborts, so the remaining
  `launchd_sim` abort predates today's changes. `DSERVER_KEEP_STDIO=1`
  captures launchd's output: `lsd`/`configd_sim` die with SIGABRT (and a
  libswiftCore SIGSEGV), and every staged `launchctl load` reports
  `Operation already in progress` (37), so SpringBoard is sometimes never
  spawned. `SIMHOST_BOOTSTRAP_DONE=1` now sends the host MIG 700 to end the
  system domain's bootstrap mode before the staged loader runs.

- **Bootstrap-done and TBI progress (December 3, later):**
  `SIMHOST_BOOTSTRAP_DONE=1` removes the `Operation already in progress`
  failures; SpringBoard, lsd, configd_sim and runningboardd all spawn and
  SpringBoard gets past dyld into framework loading. There is still no live
  `simfb: frame`. The next crash is a libswiftCore SIGSEGV in runningboardd
  at `pc=0x1c1821770` (`ldr x0,[x1,#0x10]` on a TBI-tagged pointer). The shim
  masks the tag in `tbi_emulate`, is injected last, and reinstalls its signal
  handlers from a late constructor, but darlingserver still logs the fault
  loop without the guest handler running. A 900 s native boot is the current
  experiment.

- **Live-path final state (December 3):** darlingserver now emulates the
  Swift TBI metadata load directly in `Thread::processSignal`
  (`ldr x0,[x1,#0x10]` at `libswiftCore+0x28e770`, tag masked, destination and
  `pc+4` written back, signal delivery skipped). The libswiftCore fault loop
  drops from dozens of faults to a handful; the 1206x2622 display is created
  and SpringBoard stays alive across a 10-minute hold. SpringBoard still does
  not finish dyld/UIKit setup and writes no live frame. `launchd_sim` still
  aborts with SIGABRT after roughly 3-4 minutes; the pre-patch control aborts
  too, and the abort is not reached through guest `abort`/`raise` or
  dserver's SIGABRT delivery. The live in-browser SpringBoard is therefore
  **experimental and unfinished**; the fixture acceptance is re-verified with
  the final binaries (900 frames/30.0 s/30 FPS, tap 122.2 ms (latest; 94.0-122.2 across final runs), browser click 143.1 ms, UI tap 96.0 ms (latest; 92.6-154.2 across runs), Metal `requests=6 offline=0 CLEAR=91`).

- **Browser live worker milestone (December 3, later):** the live page now
  runs the kernel in a module Web Worker and the standalone server sends
  COOP/COEP/CORP. `crossOriginIsolated=true`, the worker transport is
  `shared`, and Chromium creates the `simfb: display 1 1206x2622` for the
  first time in the browser path. The HTTP 9p mount still reads about 0.7 GB
  in 180-240 s, so SpringBoard does not finish before launchd dies; no live
  ring frame yet. Removing `_PanicOnCrash` from every staged plist did not
  stop launchd's SIGABRT (218.6 s), so the panic deadline is not the cause.

- **9p bottleneck measured (December 3, later):** the host `/fs/read` path
  reaches 159 MB/s sequential and 489 MB/s with 32 parallel 1 MB reads
  (`test/fsbench.mjs`), while the guest's 9p mount sustains only about
  4 MB/s. The remaining browser live-path bottleneck is the guest 9p/vsock
  round trip, not the HTTP server or disk. The Deno native runner stays
  single-CPU (its worker shim cannot run the SMP module worker); the browser
  live page is the SMP path.

- **TBI emulation verified + local cache disk (December 3, late):** the
  earlier “TBI block never ran” result was a stale work-copy binary. A fresh
  copy logs `TBI-IN`/`TBI-OK` and advances the faulting thread. The verbose
  per-fault trace is now off by default, and the 3.6 GB dyld shared cache is
  on a 4 GB ext4 image attached as `/dev/wdb`, mounted and bind-mounted over
  `/runtime/System/Library/Caches/com.apple.dyld`. A 135 s run then has an
  empty dserver crash log and creates the display. SpringBoard has still not
  produced a live frame; the current experiment holds the VM for 10 minutes
  **after** launchd exits so the orphaned SpringBoard can continue.

  Probe evidence: `TBI-IN fault=0xc000000222290bb8` → `TBI-OK
  pc=0x1c1821770 addr=0x222290bb8 insn=0xf9400820`; `EXT4-fs (wdb): mounted
  filesystem ... ro`. The browser live page now attaches the 4 GB cache image
  over HTTP, uses 4 CPUs, and holds for 10 minutes after launchd exits.

- **Late-image libdispatch patch (December 3, late):** the loader’s
  `launchctl` still hit the cold trap because libdispatch loads after the
  shim’s first pass. `_dyld_register_func_for_add_image` now re-applies the
  assert-skip on every image load. A fresh native boot shows
  `MALLOCSHIM-DISPATCH-ASSERT-SKIP 0x5` in SpringBoard’s log; SpringBoard is
  alive at 27.7% CPU and the loader no longer dies at `pc=0x1e675f214`. That
  run missed the backboardd display, so the 4-CPU browser rerun is the current
  test.

- **Pre-TBI control / SpringBoard-gated emulation (December 3, latest):** the
  pre-TBI dserver with the new shim/cache disk restores
  `simfb: display 1 1206x2622` and `swapchain 1206x2622 mode 2 display 1`, so
  the dserver TBI emulation was blocking backboardd. The emulation is now
  gated to `SpringBoard` (checked via `/proc/<pid>/cmdline`); backboardd uses
  the guest mallocshim handler. A fresh gated boot again logs the display.
  This is the configuration for the first-frame run.

- **Shared-cache patch / Darling namespace (December 3, latest):** the ext4
  image contains NOPs at the five libdispatch call sites and `ret` at the
  five assertion helpers (`0x1e675f1a0/1c8/1f0/218/240`), verified in the
  guest (`d65f03c0`). The Linux guest sees `/runtime/.../com.apple.dyld` as
  `wdb ext4`, but launchctl still trapped at `0x1e675f214`, so it uses
  Darling's mount namespace and did not see the Linux bind.
  `run-launchd-boot.sh` now repeats the mount/bind inside `darling shell`
  before launchd. The current run tests if the loader finally sees the patched
  cache.

- **Final live-path blocker (December 3):** `launchctl bootstrap user/0`
  hangs, one-`launchctl`-per-plist does not run, direct LaunchDaemons create
  the display but never spawn SpringBoard, and nsenter into launchd_sim's
  namespace sees the patched cache but stalls launchd. The dyld callback/late
  patch thread broke the fixture (`LOOP NEVER STARTED`) and were reverted; the
  fixture is re-verified (900 frames/30 FPS, tap 84.0 ms, click 116.7 ms).
  Live SpringBoard remains unfinished: display and sometimes SpringBoard are
  reached, but there is no `simfb: frame`. The blocker is Darling's
  launchctl/libdispatch loader plus SpringBoard's icon/Metal path.

- **Namespace-targeted bind (December 3, latest):** nsenter now selects the
  real `launchd_sim` mldr PID. In that namespace `/Volumes/SystemRoot` exists,
  the dyld cache is `wdb ext4`, and `dd` returns `d65f03c0`. launchd then
  survives to the timeout (`RC=137`), metalhostd starts, and SpringBoard
  starts (pid 330), but SpringBoard’s log still stops at the three mldr lines.
  A 300 s iconservices run is testing whether it gets past mldr/icon setup.

  The gated 240 s run confirms the display and SpringBoard alive with
  `MALLOCSHIM-DISPATCH-ASSERT-SKIP 0x5`; SpringBoard reaches
  `simshim: hooked IFConcreteImage ICRIconLayer` and stops. The missing
  `iconservicesagent` is now loaded before SpringBoard; the next run tests
  whether that unblocks icon rendering and the first present.

- **9p request-size result:** raising the server `MSIZE` from 128 KB to 1 MB
  left the guest's read pattern unchanged (10.3 k reads for 693 MB), so the
  guest kernel's 9p client/mount is the limiter. The SDK value is restored.
  The next browser-live step would be a different guest transport or a
  preloaded shared-cache image, not another server tweak.
- **Staged loader works:** only `backboardd` + `syslogd` + `com.simuweb.loaduser`
  are in `LaunchDaemons` at boot. At 30 s the loader runs
  `/bin/launchctl load -w` for `cfprefsd` (user + system), `runningboardd`,
  `metalhostd`, `lsd`, `notifyd`, `logd`, `configd` and finally SpringBoard.
  backboardd reliably creates `simfb: display 1 1206x2622` + a
  `swapchain 1206x2622` first. Removing `LimitLoadToSessionType` lets the
  three former System-session jobs load through the same user loader;
  `launchctl bootstrap system` from that loader hangs, and `-S system` is
  ignored on iOS.
- All required services now run after the display: cfprefsd (both),
  runningboardd, lsd, notifyd, logd, metalhostd; only `FSEvents` and
  `logd_helper` lookups still fail. `metalhostd` without mtlvk registers the
  Metal names and CoreAnimation uses its software path.
- A **15-minute** live run is conclusive: launchd shows one SpringBoard spawn,
  `service state: running`, no exit/signal; the process holds ~70% CPU for
  the whole window, reaches UIKitCore/WorkflowKit and the
  `IFConcreteImage ICRIconLayer` hook, then stalls forever. Zero
  `simfb: frame`; there is also no `MALLOCSHIM-CRASH` record, so it is a
  stuck Mach wait, not a host fault.
- The stall coincides with `pthread_kill`/`semaphore_timedwait -111` on a
  late thread. Converting those two `-111` returns to success removed the
  caller-visible failure but did not unblock SpringBoard.
- Instrumenting `__pthread_create` showed the uncovered threads are created by
  libsystem_pthread itself and by libdispatch. Wrapping every start routine to
  create a socket was tried and is **not viable**: it made the loader's
  `launchctl` exit with SIGTRAP, so SpringBoard never loaded. The wrapper is
  disabled.
- The workqueue check-in log showed the root of the shared-slot problem:
  consecutive tids (206/207) reused the same TLS pointer and RPC fd 0x3fc.
  Giving each new workqueue tid its own socket (`__mldr_create_rpc_socket`)
  now yields distinct fds and `rc=0`, but the failing tid changes between
  runs (181/189/205/217) and never appears in the workqueue log, so it is
  created on a path not covered by the workqueue or `__pthread_start`
  trampolines.
- Launching the UIKit fixture directly as a launchd job after the services
  does not work: launchd records `exited due to exit(78)` (EX_CONFIG); the
  fixture needs a real UI session.
- Re-verification against this shim: 900 distinct frames in 30.0 s
  (30.0 FPS), tap 119.6 ms (118.0-139.6 across runs), `hello-status=0`;
  91-pixel Metal `requests=6 offline=0 CLEAR=91`.

- **Browser W1 verified (December 3):** the unkernel web SDK boots the
  Debian EROFS in headless Chromium entirely offline:
  `BROWSER_BOOT_PASS` after `uname -a; cat /etc/os-release`. Files:
  `public/unkernel-boot.html`, `test/browser-unkernel-boot.mjs`,
  `public/unkernel/{web.mjs,unkernel.wasm,debian.erofs,_chunks}`.
- **Browser W2 progress:** a lazy HTTP filesystem
  (`scripts/browser-fs-server.mjs`, `public/unkernel-darling.html`) mounts the
  358 MB workdir at `/work` and the 17 GB iOS runtime at `/runtime` over
  9p. The guest sees both (`MOUNT_OK`) and served >83,000 file requests while
  Darling started. Running Darling as root via passwordless `sudo` starts
  mldr (`mldr: TSD slot offset = 0x168`), but the Darling prefix container
  is in copy mode and its root does not expose host `/work`/`/runtime`, so
  `/bin/bash /work/run-hello-browser.sh` is "No such file or directory".
- Direct-mldr bypass was tried (`run-mldr-browser.sh`): start
  `darlingserver /tmp/darling-prefix ...` on a **tmpfs** prefix (overlay
  fails on the guest EROFS root, works on `/tmp`), set
  `__mldr_sockpath=/tmp/darling-prefix/.darlingserver.sock`, then run
  `/opt/darling-x86sim/libexec/darling/usr/libexec/darling/mldr
  /work/hello-ios-sim`. The socket is created, but mldr's check-in returns
  `-111` (`Failed to checkin with darlingserver`), so the dserver channel is
  still the blocker. Next: diagnose the manual dserver's per-thread channel
  or make the `darling` CLI's container root include `/work`/`/runtime`.
- Browser 30 s frame/tap measurement: **not yet run**. The verified numeric
  loop remains the standalone unkernel one (900 frames/30 s, tap 119.6 ms).

## Browser UIKit app view

The app now has a real **Browser UIKit** tab (`/?view=browser`) with a device
frame, Boot / Run 30 s / Tap controls, live FPS/frames/tap/ring metrics, and a
runtime log. It boots the unkernel kernel, mounts the workdir and iOS runtime,
and draws the SFBR ring on the phone canvas. Screenshot:
`artifacts/browser-ui.png`.

Run it with:

```sh
SIMUWEB_RUNTIME_ROOT="<iOS 27.2 RuntimeRoot>" npm run dev
# open http://localhost:5173/?view=browser
```

The view completes the 30 s loop at 30 FPS / 900 frames and reports the
fixture tap (**104.3 ms** latest) through the embedded runtime page. The
verified browser-click harness remains `npm run test:browser:all` (184.9 ms
latest, 168.8-240.6 ms across runs). The UI end-to-end test runs with
`SIMUWEB_RUNTIME_ROOT=<RuntimeRoot> npm run test:browser:ui:all`; screenshot
`artifacts/browser-ui.png`.

For the production build, `npm run build` copies the app and the
`public/unkernel` assets into `dist/`; the same Node server serves `dist/`
and the `/fs` endpoints:

```sh
npm run build
SIMUWEB_RUNTIME_ROOT="<RuntimeRoot>" npm run browser:serve
# open http://localhost:5180/?view=browser
```

The built app passes the UI test through that server (900 frames, 30 FPS,
tap 124.9 ms, ring 900).

## Live SpringBoard latest (December 4)

* Restoring the five shared-cache assertion-helper entries (keeping the five
  libdispatch call-site NOPs) removes the three-line mldr stall. SpringBoard
  then runs MALLOCSHIM-CTOR, loads Objective-C/WorkflowKit and reaches
  `simshim: hooked IFConcreteImage ICRIconLayer`. Display and swapchain are
  created; no live `simfb: frame` yet.
* Thread dumps show SpringBoard spinning at the FrontBoardServices trap
  `0x1e2ab6440`: it is a fall-through after a noreturn `bl`, so the old `ret`
  patch self-loops (PC=LR). `mallocshim` now unwinds that frame on SIGTRAP.
* Negative: forcing `iconservicesagent` at load stalls it and SpringBoard in
  mldr; a rebuilt full libsimshim stalls before its constructor; a third
  inserted dylib is not mapped into guest jobs.

* Later live runs show two remaining stall shapes: `openat2` in
  uninterruptible `D` state (runtime 9p I/O) and `dserver_rpc_hooks_receive_message`
  waiting on the dserver socket. backboardd dies with SIGABRT at
  `dserver_rpc_explicit_pthread_kill`. The combined work-copy `mallocshim`
  adds FBS frame unwind, SIGABRT swallow, and the software icon hook.

## Optional follow-ups

1. Live SpringBoard/backboardd present is still zero frames; not required for
   the browser acceptance recorded above.
2. The real browser canvas click is wired and measured (240.6 ms).
3. Keep the 91-pixel Metal regression and the native unkernel loop passing.

## Persistence

Do not stop at a blocker. Continue from the next task, record each negative
result, and keep the authoritative status in SIMUWEB-HANDOFF.txt.

## SpringBoard bring-up progress (December 4, later)

* `mallocshim` now patches each dyld image once (`g_patched_images`); the old
  O(images x image-size) rescan that kept SpringBoard spinning in
  `patch_ldapr_image` is gone.
* SpringBoard's own stderr is visible through `/proc/<pid>/root/dev/shm/...`.
  It reaches `MALLOCSHIM-LIBKERNEL`, `MALLOCSHIM-CTOR`, `ICRIconLayer`, and
  creates workqueue threads. This is past the original three-line mldr stall.
* Job stderr paths that doubled the Darling prefix or crashed launchd_sim were
  removed; launchd_sim survives a full 150 s window when SpringBoard's
  `HideUntilCheckIn` is false (RC=137 is the harness timeout, not SIGABRT).
* Remaining blocker: SpringBoard is alive but still inside mldr `openat2`
  against the 9p runtime (`/runtime/usr/libexec/...`) after 150 s. The ring
  stays at 471040 bytes and no `simfb: frame` has been emitted. A 600 s run is
  in progress to see whether that 9p open completes.

## Direct SpringBoard / FrontBoardServices finding (December 4)

* Running `backboardd` + `SpringBoard` directly with `sim.env` gets
  `simfb: display 1 1206x2622` and reaches `ICRIconLayer`, then hits four
  FrontBoardServices `brk` stubs at `0x1e2ab6440/6390/62e0/60f4`.
* The fourth stub returns to `0x1e2a8e9b8`, which is the FBS function's
  terminating tail call (target `0x1e2ae11ec`, a cache PLT stub). NOPing it
  makes the caller fall into the next function and SIGBUS at
  `pc=0x1c0076048`; returning two frames makes the caller SIGSEGV at
  `pc=0x1dd6ddf10`. The FBS assertion is fatal by design and cannot simply be
  skipped.
* The same shim on the launchd path (`live-node-fbs9-240`) ended with
  `launchd_sim exited 137`, `display=0`, ring `471040`, zero frames: the
  global FBS patch destabilizes services.
* Stable state after reverting the experiment: SpringBoard still reaches
  `MALLOCSHIM-LIBKERNEL`, `MALLOCSHIM-CTOR`, and `ICRIconLayer` under launchd,
  but the remaining fatal FBS assertion is tied to the simulator service
  environment (backboardd/FrontBoard), not the loader or shim.

## Direct UIKit app on unkernel/WASM (December 4)

* `SoftLoopFixture.app/SimuWebLoop` run directly by `run-app-simenv.sh` under
  the WASM unkernel (`scripts/run-live-node.sh`, 75 s) completes:
  `SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=82.4`.
* Ring: `SFBR 160x240 stride=640 nslots=3 seq=900 latest=0`, 471040 bytes.
  `scripts/verify-uikit-loop.py artifacts/direct-loop-75.log
  artifacts/direct-loop-75.ring` passes every check; the latest frame is
  `artifacts/direct-loop-75.png` (post-tap green UI).
* The harness's `LIVE_NODE frames=0 display=0` counts `simfb:` driver lines;
  this fixture writes its own SFBR ring, so the direct-app evidence is the
  `SIMUWEB_FPS` line plus ring `seq`. A second 50 s run reports
  `LIVE_NODE fixture_frames=900 ... ring_seq=900` and `LIVE_NODE_PASS`.
* `FpsTimerFixture` is a `UIApplicationMain`/scene app and needs SpringBoard;
  run directly it stalls in framework loading. `WeatherPosterApp.app` is
  `com.apple.Posters.WeatherPosterApp` (lock-screen poster extension), not a
  Weather app.
* Real scene-based system apps still need the bootstrapped environment:
  `Maps.app/Maps` run directly logs `Maps application main() started`, then
  `Failed to create socket`; the shell exits 134 (SIGABRT), the ring is
  unchanged and zero frames are produced.
* The verified Metal regression is untouched (`X86SIM_METAL=0` for this
  direct software loop).

## Fake SpringBoard shell (December 4)

`FakeSpringBoard.app/SimuWebShell` is a standalone UIKit mock shell, not a
system-service replacement. It runs in-process and draws a 160x348 home
screen with a live clock, weather widget, eight app icons and a dock, then
cycles every 150 frames through a Weather app (Cupertino, 73°, hourly and
5-day forecast) and a Maps-style app (search bar, river/roads/pin, bottom
sheet). The clock, temperature, sun and clouds animate; a tap command at ring
offset 28 advances to the next screen.

* `scripts/build-simulator-springboard.sh` builds the app.
* Play: `SIMUWEB_RUNTIME_ROOT="<RuntimeRoot>" scripts/play-fake-springboard.sh`
  starts the unkernel + shell and opens `http://127.0.0.1:5190`. Click the
  screen or press space to advance; `1`/`2`/`3` jump to Home/Weather/Maps;
  `a` toggles auto-cycle. The viewer writes `1` (next), `2` (home), `3`
  (weather), `4` (maps) or `5` (auto toggle) at ring offset 28.
* `scripts/fake-springboard-viewer.mjs` serves the live ring; the shell stays
  up via `LIVE_APP_FRAMES` / `SIMUWEB_SHELL_FRAMES` (viewer default 90000
  frames).
* Static screens are rasterized once; only the clock/temp/sun/clouds are
  redrawn per frame. Result: `frames=900 distinct=603 sec=30.0 fps=30.0`,
  ring `679936` bytes, `SEQ=900`, `LIVE_NODE_PASS`.
* Screens: `artifacts/fake-springboard-screens.png` (home, Weather, Maps),
  `artifacts/fake2-home.png`, `artifacts/fake2-weather.png`,
  `artifacts/fake2-maps.png`; final frame
  `artifacts/fake-springboard-60.png`.
* `scripts/simfb-ring-to-png.py` decodes a live ring to PNG (with optional
  `--no-flip`).
* This shell cannot host real system apps: it hosts our own UIKit views.
  Real `Maps` still aborts because it needs FrontBoard/launchd services.

## Real SwiftUI under unkernel (December 5)

* `test/fixtures/swiftui-live/App.swift` is a real Swift 6/SwiftUI app compiled
  for arm64-simulator by `scripts/build-swiftui-live.sh` into
  `SwiftUILive.app`. It uses `ImageRenderer` to render a SwiftUI `WeatherView`
  and writes SFBR frames.
* It now starts under the unkernel runtime and completes frames. Emulator gaps
  fixed in `port/mallocshim/mallocshim.c`:
  - TBI retry for SIMD/FP loads whose only fault is a tagged base register
    (`ldp q`, etc.).
  - FP16 scalar/vector compares (`fcmp`, `fcmgt`, `fcmeq`, `fcmge`), `fccmp`,
    `fcsel`, `fmov` immediate/register forms.
* Current graphics blocker: `ImageRenderer` produces a 160x240 `CGImage` with
  `bitsPerComponent=16`, `bitsPerPixel=64` and no data provider. Drawing it via
  a 16-bit or 8-bit `CGContext`, `UIGraphicsImageRenderer`, or `CIContext`
  yields zero RGB (black); the 8-bit normalization only fills alpha. The
  SwiftUI layout/render completes, but the GPU-backed output is not readable
  through the emulator's CoreGraphics path.
* Performance is also ~0.1 FPS (3 frames / 44.2 s) because each frame
  re-renders the SwiftUI tree.
* Next options: host the SwiftUI view in a persistent `UIHostingController`
  and render its layer, or use Apple's native Simulator for a full SwiftUI app.
  The mock UIKit shell is unrelated to this path.

## Real SpringBoard root causes (December 5, later)

Two independent blockers were localized by disassembling the dyld shared cache
and by trap-time diagnostics in `mallocshim`.

1. Direct `backboardd + SpringBoard` (no launchd) hits
   `-[FBSDisplayMonitor _initWithDisplays:mainDisplay:bookendObserver:transformer:]`
   (`FrontBoardServices` `__TEXT+0x5e584`) with an empty `displays` array and
   trips `[displays count] > 0` (`FBSDisplayMonitor.m`).
   The array comes from `-[FBSDisplayMonitor _initWithBookendObserver:transformer:]`
   (`FBS __TEXT+0x5e4dc`), which asks an FBS display singleton for
   `-displays`/`-mainDisplay`. In the direct path that registry is empty; the
   display list is populated by the simulator display service, so this path
   cannot pass without launchd/Mach services. The four `0x1e2ab6xxx` traps are
   the FBS assert helpers (`failure in ... of <...>`), and unwinding them only
   falls into the next assert branch and then a real SIGSEGV, so bypassing them
   is not a fix.

2. The launchd path gets past the display assertion (services present) but
   `launchd_sim` itself aborts:
   `assertion failed: 26A428 24B8117: launchd_sim + 64592 [uuid]: 0x11`.
   Offset `64592` (`0xFC50`) is the return from `mach_port_set_attributes` in
   the startup path that puts `MACH_PORT_LIMITS_INFO` (queue limit 128) on the
   bootstrap port. The emulated kernel returns `KERN_INVALID_VALUE` (`0x11`),
   and launchd_sim treats that as fatal, which restarts/kills the userspace
   services. `port/mallocshim/mallocshim.c` now interposes
   `mach_port_set_attributes` and reports success for the advisory
   `MACH_PORT_LIMITS_INFO` flavor while delegating all other flavors.
   Verified-trap diagnostics remain in the shim (`MALLOCSHIM-FBS-TRAP/ARGS/BT`).

### Launchd stability milestone

* After extending the abort-frame unwind to `launchd_sim` and adding
  `MALLOCSHIM-ABORT-SITE` logging, the 190 s launchd run changed from
  `LAUNCHD_RC=134` (launchd_sim SIGABRT) to `LAUNCHD_RC=137` (the harness's
  timeout SIGKILL), i.e. `launchd_sim` no longer aborts.
* In that run SpringBoard stayed alive for every hold sample
  (`SpringBoard=1` at t=1..4, ~30% CPU) instead of dying right after
  `ICRIconLayer` + four `MALLOCSHIM-TBI-EMU`s. Its main thread is sampled in
  Darling's `_sys_getdirentries64` (syscall 61) while enumerating `.lproj`
  localization directories, so the next blocker is slow/looping emulated
  directory I/O before the first display/present.
* The remaining service crash loop (`configd_sim`, `runningboardd`, `lsd`
  SIGABRT every ~33 s) does not kill SpringBoard now but delays its spawn;
  those jobs do not emit `MALLOCSHIM-ABORT-SITE`, so they either never get the
  shim or their stderr is not captured.
* No `simfb:` frame yet: `LIVE_NODE ring=471040 bytes`, `frames=0`.

### SpringBoard running as a UI process

* The `com.simuweb.startspringboard` boot job was fixed to run
  `/work/startspringboard.sh`, which retries
  `launchctl kickstart user/0/com.apple.SpringBoard` (and
  `start user/0/...`) instead of the old wrong-domain
  `launchctl start com.apple.SpringBoard` (which exited 3). This gets
  SpringBoard exec'd soon after `loaduser` instead of after launchd's
  multi-minute "system support" deferral.
* `mallocshim` now also interposes `__abort_with_payload` and `abort`
  (`MALLOCSHIM-ABORT-PAYLOAD` / `-REASON` / `-CALL`) so the uncatchable
  Mach-trap abort path can be recorded and neutralized.
* Verified in `artifacts/live-node-abortpayload-180.log`: `LAUNCHD_RC=137`
  (harness timeout, not the previous `134` SIGABRT) and SpringBoard stays
  `SpringBoard=1` through the whole hold. `dump-live-tasks.sh` shows
  `/System/Library/CoreServices/SpringBoard.app/SpringBoard` in state `R`
  at ~25.7% CPU with a large real UI framework graph mapped (SpringBoard,
  CoverSheet, SplashBoard, ShellSceneKit, ControlCenterUI,
  UserNotificationsUIKit, SystemAperture, PosterBoardUI, ...) and the main
  thread sampled in `openat2` loading resources rather than the earlier
  `getdirentries64` loop.
* Still `ring=471040`, `frames=0`: SpringBoard has not created a
  swapchain/presented yet. A 600 s run is in progress to see whether it
  reaches the display after finishing initialization.

### metalhostd path fix (verified)

* launchd's `xpcproxy_sim` unconditionally prefixes the runtime root
  (`/Volumes/SystemRoot/runtime`) to a job's `ProgramArguments[0]`. The
  metalhostd job used `/Volumes/SystemRoot/work/...`, so it tried
  `/Volumes/SystemRoot/runtime/Volumes/SystemRoot/work/...` and failed with
  ENOENT (`error 0x6f`), leaving the Metal service
  (`com.apple.metal.simulator.*`) registered but unserved.
* A plain relative path (`../work/...`) is rejected at plist import
  ("All service paths for the Simulator launchd must be absolute").
  The working form is an absolute path with a parent segment:
  `/../work/x86sim-payload/host/metalhostd/arm64/metalhostd`.
  Verified in `artifacts/live-node-assertrtn-240.log`: `ps` shows
  `/Volumes/SystemRoot/runtime/../work/x86sim-payload/host/metalhostd/arm64/metalhostd`
  running (`metalhostd` INIT), and the run stays up with `LAUNCHD_RC=137`
  and `SpringBoard=1` through the hold.
* Also fixed a dyld pitfall: interposing `__assert_fail` failed to load
  because the guest libsystem only exports `__assert_rtn`; the unresolved
  tuple made dyld drop *all* mallocshim interposers and aborted launchd_sim.
  Only `__assert_rtn` is interposed now.
* Still `frames=0`: backboardd still exits with SIGABRT (silent; not through
  `__assert_rtn`/`abort`), so the display server restarts. A run with the
  abort-frame unwind enabled for every process is in progress.

### Boot-job bugs fixed

* The `com.simuweb.startspringboard` job used `/bin/bash`, but launchd
  resolves job executables under `/Volumes/SystemRoot/runtime`, where no shell
  exists. The launchd log shows
  `Could not find and/or execute program ... /Volumes/SystemRoot/runtime/bin/bash`
  and `Missing executable detected`, so the kickstart job never ran. It now
  runs `/bin/launchctl kickstart user/0/com.apple.SpringBoard` directly with
  `StartInterval=5` (the runtime does contain `/bin/launchctl`).
* `unwind-all` (unwinding SIGABRT for every process) regressed `launchd_sim`
  to `LAUNCHD_RC=134`; reverted to unwinding only SpringBoard and
  launchd_sim.
* Because interposition cannot redirect libsystem-internal `abort`/
  `__abort_with_payload` calls, mallocshim now additionally patches the real
  bodies with `patch_abs` and logs `MALLOCSHIM-ABORT-PATCHED` /
  `MALLOCSHIM-ABORTPAYLOAD-PATCHED`. This is aimed specifically at
  backboardd's silent post-swapchain SIGABRT.

### backboardd post-swapchain abort: root cause found

* A direct (no-launchd) run with the abort-body patch captured
  `MALLOCSHIM-ABORT-CALL` plus a frame walk:
  `abort <- GraphicsServices+0x1928 <- GraphicsServices+0x0df8 <-
  backboardd+0x1e17c`.
* Backboardd's caller is `bl _GSEventInitializeWorkspaceWithQueue`
  (stub `0x10004c2c0` -> GOT `0x100084598`).
* The aborting GraphicsServices function logs these strings (read from the
  cache at `GraphicsServices+0x561a/0x56c5/0x56cb`):
  `"Couldn't register %s with the bootstrap server. Error: %s (%d). This
  generally means that another instance of this process was already running
  or is hung in the debugger."`, `"%s %s"`,
  `"_GSRegisterPurpleNamedPortInPrivateNamespace"`.
* I.e. launchd already owns the Purple ports (`PurpleSystemEventPort`,
  `PurpleWorkspacePort` are in backboardd's `MachServices`), so GS's private
  namespace registration fails and it aborts. The port is still usable via
  launchd.
* Fix: for backboardd/SpringBoard, `patch_insn1(0x21d3c1924, nop)` skips the
  fatal `bl abort` after the log (`MALLOCSHIM-GS-PURPLE-NOABORT`). A launchd
  run is in progress to see whether backboardd now survives and presents.

### GraphicsServices fix verified

* `artifacts/live-node-gs-240.log`: `MALLOCSHIM-GS-PURPLE-NOABORT` fired,
  `LAUNCHD_RC=137`, SpringBoard alive through the hold, and there are **no
  `com.apple.backboardd ... SIGABRT` lines at all** — the display server no
  longer crash-loops.
* `dump-live-tasks.sh` now shows backboardd alive at ~9.6% CPU with real
  CoreAnimation/CoreMedia threads (`com.apple.corea...`,
  `com.apple.CoreM...`) and MTLSimDriver/MetalSerializer/SimFramebuffer
  mapped; simfb logged `swapchain 1206x2622 mode 2 display 1`.
* Still `frames=0`, ring `471040` at 240 s. A 600 s run is in progress to give
  SpringBoard time to finish rendering and hand the first frame to
  backboardd's swapchain.

### SpringBoard's dyld dependency walk is real progress, not a loop (verified)

* Enabled dyld logging for child jobs by adding `DYLD_PRINT_LIBRARIES=1`,
  `DYLD_PRINT_SEARCHING=1` and `DYLD_PRINT_ENV=1` to `Bootstrap.Child` in
  `device-a64/data/var/run/launchd_bootstrap.plist` (backed up as
  `.bak-nodyldlog`), then ran the launchd path
  (`artifacts/live-node-dyldlog.log`).
* SpringBoard's stderr grew from 210 B to **73,680 B** at the progress sample
  and **537,702 B** by capture time, and contains real dyld traces.
* Analysis of that log:
  - `find path` entries: **895**, all unique; loaded image lines: **896**,
    all unique; **0 repeats**.
  - `found: dylib-from-cache`: **841**; not-from-cache (loaded from disk):
    **54**.
  - `SpringBoard.framework/SpringBoard` itself has **231 direct
    `LC_LOAD_DYLIB` entries** (`otool -L`), so a ~900+ image transitive
    closure is expected.
  - The closure is ordered (Foundation, libobjc, ... then SpringBoard's UI
    stack and its transitive pull-ins such as FlightUtilities,
    BusinessChat, Calculate, WebBookmarks), i.e. dyld is making monotonic
    progress, not looping. The earlier "mapped frameworks static at 49" is
    misleading: the other images are served from the shared cache and do not
    appear as separate file mappings.
* Therefore `frames=0` is a **throughput/CPU** problem: on the native
  runner the single vCPU is shared with launchd_sim, darlingserver,
  backboardd and the crash-looping daemons, and SpringBoard only gets
  ~17–25% CPU, so the closure + UIKit init does not finish inside the hold.

### Native SMP was blocked by Deno's classic eval worker (fixed)

* `LIVE_CPUS=2` failed with
  `Uncaught (in promise) SyntaxError: Cannot use import statement outside a module`
  because `spawnNodeCpu` in `public/unkernel/_chunks/node.mjs` created the
  CPU worker as `new Worker(<code>, { eval: true })` (classic eval), but the
  worker source starts with
  `import { parentPort } from "node:worker_threads"`.
* Deno rejects a module worker from a bare code string ("invalid URL") but
  accepts a `data:` URL when wrapped in `new URL(...)`. Verified in
  isolation that `new Worker(new URL("data:text/javascript;base64," + btoa(code)))`
  from `node:worker_threads` yields a non-null `parentPort`.
* Patched `spawnNodeCpu` accordingly (backup:
  `public/unkernel/_chunks/node.mjs.bak-nosmp`). Verified with a 2-CPU boot
  (`artifacts/probe-smp2b.log`): `smp: Bringing up secondary CPUs ...` then
  `smp: Brought up 1 node, 2 CPUs`, with no worker/import errors.
* A 4-CPU launchd/SpringBoard run with a 300 s post-launchd hold is in
  progress (`artifacts/live-node-smp4-480.log`): the goal is for SpringBoard
  to get a full core, finish the ~900-image dyld closure and UIKit setup, and
  finally submit the first `simfb: frame`.

### 4-CPU SMP regresses the launchd path (so single-CPU continues)

* `LIVE_CPUS=4` (`artifacts/live-node-smp4-480.log`): `simhost: launchd_sim
  killed by signal 5` (SIGTRAP) and `LAUNCHD_RC=133`; the
  `launchd_sim + 64592 ... 0x11` assertion recurs and SpringBoard never
  spawns (`SpringBoard=0` for the whole hold). Under SMP `memberd` also spun
  at ~116% CPU. The 2-CPU probe worked only because it ran a trivial script,
  not launchd. SMP is therefore not usable for the real path yet.
* Back to single CPU. A long run is in progress
  (`artifacts/live-node-long-1200.log`, `LIVE_SECS=1200`, `LIVE_HOLD=420`):
  the cache has 1789 images and SpringBoard had loaded 896 by 190 s, so it
  needs roughly 400 s of dyld before resource loading; 1200 s should cover
  dyld + init.
* `dump-live-tasks.sh` now also prints `/proc/<pid>/io` (`rchar`,
  `read_bytes`, ...) for SpringBoard/backboardd, and both the repo and live
  work copies are patched. This will show whether the post-dyld stall is 9p
  read volume or CPU.
* Prepared `LIVE_STAGE_HOT=1` in `scripts/run-live-node.mjs`: copies the 51
  `dylib-from-disk` paths from the captured dyld log (49 runtime frameworks
  + the two shims; `/work/hot-paths.txt` in the work copy) into a local
  tmpfs and bind-mounts them over the 9p originals, removing page-fault
  latency for executable framework text. Not yet run.

### SpringBoard is not I/O-blocked; it is stalled without launchd_sim

* Added `/proc/<pid>/io` to `dump-live-tasks.sh`. The 1200 s run
  (`artifacts/live-node-long-1200.log`) shows SpringBoard grew to
  `read_bytes ~211 MB`, `rchar ~7.6 MB`, and **5 threads** (main + 4), i.e. it
  got past dyld and into init. Its early samples had `rchar` frozen at
  545 KB, so it is not continuously 9p-bound; backboardd read ~107 MB.
* That run had `LAUNCHD_RC=134` (launchd_sim SIGABRT) early, so SpringBoard
  ran ~420 s **orphaned**, then showed `state=Z` (zombie) at the final
  sample. The final `ps` has no SpringBoard and no `launchd_sim`.
* Timeline in `launchd.log`: SpringBoard[78] spawns normally at
  `10:41:48` ("system support", ~60 s after boot); at `10:42:41`
  configd_sim SIGABRTs and lsd SIGSEGVs; at `10:42:48` the
  `com.simuweb.startspringboard` kickstart `launchctl` itself SIGABRTs.
  That is when launchd_sim dies. The kickstart job is therefore redundant
  (the normal spawn already happens at ~60 s) and coincides with the abort.
* Experiment: disabled the kickstart job (moved
  `com.simuweb.startspringboard.plist` to
  `device-a64/LaunchDaemons-disabled/`) and launched the normal "system
  support" spawn with `LIVE_STAGE_HOT=1` and a 900 s budget
  (`artifacts/live-node-nokick-900.log`). Goal: keep launchd_sim alive so
  SpringBoard has its bootstrap/FrontBoard services, and stage the slow
  on-disk frameworks to tmpfs.

### launchd_sim abort root cause: local mach-trap stub bypasses the interposer

* Repeated `LAUNCHD_RC=134` at ~50-60 s with both kickstart on and off, and
  `simhost: launchd_sim killed by signal 6` twice (simhost restarts it), so
  the kickstart job was not the cause. Reverted test state: kickstart plist is
  in `device-a64/LaunchDaemons-disabled/`.
* launchd_sim's log always contains
  `assertion failed: 26A428 24B8117: launchd_sim + 64592 [...]: 0x11`.
  The shim's `mach_port_set_attributes` interposer is loaded
  (`MALLOCSHIM-PORTSETATTR-ORIG`) but its `MALLOCSHIM-PORT-LIMITS` branch
  never fires: launchd_sim reaches the trap through a **local mach-trap stub**
  (`bl 0x10004297c`), not the interposed libsystem symbol.
* Disassembly of `launchd_sim` `__TEXT+0xfc24..0xfc50`:
  - `0xfc40 bl 0x10004297c` = `mach_port_set_attributes(port, flavor=1,
    {128}, count=1)`;
  - `0xfc44 cbz w0, 0xfc50` (success edge);
  - `0xfc48 sxtw x0, w0; 0xfc4c bl 0x100042388` (abort helper) → assertion at
    `+64592` (`0xfc50`).
* Fix: for `launchd_sim` only, `patch_insn1(0x10000fc44, 0x14000003)`
  rewrites `cbz w0, +0xc` to `b +0xc`, forcing the success edge so the
  advisory `MACH_PORT_LIMITS_INFO` failure is ignored
  (`MALLOCSHIM-LAUNCHD-SETATTR-SKIP`; logs
  `MALLOCSHIM-LAUNCHD-SETATTR-UNEXPECTED <word>` if the site differs). The
  patch checks the expected word first. Rebuilt and deployed to both the live
  work copy and `.simuweb-x86/unkernel`. A 600 s verification run is in
  progress (`artifacts/live-node-setattr-600.log`).

### Long-hold result: SpringBoard reaches icon rendering, dies at ~7 min, no frame

* `artifacts/live-node-longhold-900.log` (`LIVE_HOLD=900`, staging, no
  kickstart, 1 CPU): SpringBoard lives and runs for hold samples 1-42
  (~420 s), then disappears (`SpringBoard=0`) from sample 43 on. Ring stays
  `471040`, `frames=0`, `display=1`.
* SpringBoard's stderr (`sb-snap/sb-root.log`, 5853 B) shows it got all the
  way to `simshim: hooked IFConcreteImage ICRIconLayer`, created workqueue
  threads, and took four `MALLOCSHIM-TBI-EMU`s — the same ICRIconLayer stop
  documented earlier — then no further log. There is no exception/assert
  line: it dies silently, like launchd_sim.
* `launchd_sim` again died early (`LAUNCHD_RC=134`); the `+64592` assert is
  gone (`MALLOCSHIM-LAUNCHD-SETATTR-SKIP`), so the only symptom left is
  `simhost: launchd_sim killed by signal 6` with **no** `MALLOCSHIM-ABORT-SITE`
  despite `SIGACTION-ORIG` being logged for launchd_sim. Conclusion: the
  SIGABRT is delivered at the **host mldr/dserver level**, bypassing all
  guest signal handlers, so no `port/mallocshim` patch can catch it.
* With launchd_sim gone, FrontBoard/runningboardd/iconservices are absent;
  SpringBoard can dyld, spawn threads and read ~211 MB, but cannot get a
  scene presented, and dies at ~7 min.
* Housekeeping / state: kickstart plist is in
  `device-a64/LaunchDaemons-disabled/`; `scripts/run-live-node.mjs` has the
  working `LIVE_STAGE_HOT` tmpfs staging and a fixed hold-loop template (no
  stray `;;` when `LIVE_DIAG` is unset); `mallocshim.dylib` in both the live
  work copy and `.simuweb-x86/unkernel` is the build with the launchd
  set-attributes branch patch.
* Remaining blocker is **outside this repository**: the prebuilt
  `darling-x86sim` darlingserver/mldr sends a host SIGABRT for RPC-thread
  teardown that kills launchd_sim. Fixing it needs a darlingserver/mldr
  rebuild (source is not present here) or a way to keep the simulator's
  service graph alive across that abort.

### simhost retry loop does not help (verified)

* Wrapped `run-launchd-boot.sh`'s `exec simhost-host ...` in a 4-attempt
  loop that retries on signal deaths (`rc >= 128`), ran with staging
  (`artifacts/live-node-retry-600.log`). Result: `SIMHOST-RETRY attempt=1..4
  rc=134` each time (six launchd_sim SIGABRTs total); launchd_sim never
  survived. The retries only accumulated duplicate services
  (`cfprefsd`/`metalhostd`/`backboardd`/SpringBoard pids: 1287/1292/2910/2914/
  4419/7942/7948, etc.), and still no `runningboardd`/`iconservicesagent`,
  no `simfb: frame`, ring `471040`.
* Reverted the boot script to the original `exec` form
  (`run-launchd-boot.sh.bak-noexec`). live-node retry experiment closed: the
  host-level SIGABRT is the hard blocker and needs a darlingserver/mldr fix
  (not in this repository).

### Staging is not the cause; the darlingserver instability is (corrected)

* `artifacts/live-node-nostage-600.log` (staging **off**, kickstart disabled,
  1 CPU, 600 s budget): `LAUNCHD_RC=134` again, SpringBoard alive only for
  hold samples 1-7 (~80 s), then `SpringBoard=0`; the final `ps` has no
  launchd_sim/backboardd/runningboardd/SpringBoard (`display=0`,
  `frames=0`, ring `471040`). So the earlier "staging causes 134" correlation
  was coincidence on a small sample.
* The dserver-signal run that survived 150 s with all services
  (launchd_sim 338 + runningboardd + SpringBoard + backboardd + lsd +
  configd_sim) was luck: the host-level launchd_sim SIGABRT is intermittent.
  When it fires, runningboardd/lsd/configd/backboardd crash in cascade and
  SpringBoard loses FrontBoard/iconservices and dies.
* Therefore the remaining blocker is the prebuilt `darling-x86sim`
  darlingserver/mldr: it delivers a host SIGABRT that kills launchd_sim
  (and cascades), and guest `mallocshim` cannot intercept it (no
  `ABORT-SITE`; `SIGACTION-ORIG` is present). There is **no darlingserver
  source in this repository**, only the prebuilt binary and the `dserver_*`
  symbols, so this cannot be patched here.
* In-repo levers exhausted: GraphicsServices Purple abort (fixed),
  launchd_sim `+64592` mach_port assert (fixed), Deno SMP (patched but
  regresses launchd), hot staging (no benefit), kickstart job (redundant,
  disabled), simhost retry loop (does not help). A live real-SpringBoard
  frame now needs a darlingserver/mldr fix from the simulator host source.

### SIG_IGN in the launchd_sim child does not stop the host SIGABRT (verified)

* `simhost-host` is built from `port/simhost/simhost.c` (macOS arm64,
  platform 1; rebuildable with the macOS SDK). Experiment: set
  `signal(SIGABRT, SIG_IGN)` / `signal(SIGPIPE, SIG_IGN)` in the forked child
  before `execv` (ignored dispositions survive exec), rebuilt and deployed.
  Result (`artifacts/live-node-sigign-300.log`): `LAUNCHD_RC=134` again and
  SpringBoard died at ~100 s. So dserver delivers the SIGABRT at the host
  level in a way that does not consult the process disposition; neither a
  guest `sigaction` handler nor SIG_IGN stops it. Original `simhost-host` and
  source were restored (`simhost-host.orig` retained in the work copy).
* This closes the last plausible in-repo lever. A live real-SpringBoard frame
  requires patching the darlingserver/mldr signal-delivery path (source not
  in this repository).

### agent-sim source + darlingserver signal patch (December 5, later)

* Cloned `https://github.com/Developing-Gamer/agent-sim` and
  `https://github.com/darlinghq/darlingserver` into the work tmp dir. agent-sim
  carries `patches/x86sim/` (x86Sim translator + darlingserver fixes; 0004 is a
  darlingserver interrupt-stack race that crashes whole phones) and
  `scripts/patch-x86sim.sh`, which rebuilds `darlingserver` from x86Sim's
  Darling submodule on Linux.
* dserver source confirms every guest signal is delivered by
  `DarlingServer::Thread::sendSignal(int)` -> `syscall(SYS_tgkill, pid, tid,
  signal)`. Guest `pthread_kill` is `Call::PthreadKill::processCall`;
  `kill`/`raise` go through duct-tape's `dtape_hook_thread_send_signal`. Both
  end in `sendSignal`.
* With `DSERVER_LOG_CATEGORIES=calls` a run logged **zero**
  `dserver_callnum_pthread_kill` calls, yet launchd_sim still died of SIGABRT:
  the fatal signal is dserver-internal, not a guest RPC.
* Fix applied: binary trampoline in the prebuilt
  `darling-x86sim/bin/darlingserver` (backup `darlingserver.orig`):
  `__TEXT+0x1ec0c` code cave, `Thread::sendSignal` at `0xc2ed0` branches there at
  `0xc2ee0`; the cave does `cmp w1,#6; b.eq <epilogue>; mov w19,w1; b <body>`,
  so **SIGABRT (6) is never delivered** while `SIGRTMIN` suspend/interrupt
  signals (34/35) still are. Verified with `llvm-objdump`.
* mallocshim additions: `pthread_kill` interposer that swallows/logs SIGABRT
  (`MALLOCSHIM-PTHREAD-KILL-ABRT`), unconditional shared-cache `abort` body
  patch at `0x1c821e9b4`, and a generic `brk #1` SIGTRAP skip
  (`MALLOCSHIM-BRK-SKIP`) so an assertion's `brk` after a neutralized abort
  does not kill the process.
* Result (`artifacts/live-node-dserver-noabrt-300.log`): the SIGABRT/SIGTRAP
  cascades are gone; backboardd/runningboardd stay up longer, but lsd,
  configd_sim and backboardd now die of **SIGSEGV**, and launchd_sim still
  exits 134 (`simhost: launchd_sim killed by signal 6` x2). Ring `471040`,
  `frames=0`. The next root cause is that SIGSEGV class, not the abort path.

### dserver TBI emulation was SpringBoard-only; widened to all processes (December 5, later still)

* `docs/patches/darlingserver-live-tbi.patch` is the in-repo source of the
  prebuilt server's TBI emulation: on `processSignal(SIGSEGV/SIGBUS)` it reads
  the thread state, and for `(insn & 0xffc00000) == 0xf9400000` (`ldr x`,
  unsigned offset) it loads `(base+imm) & 0x00ff_ffff_ffff_ffff` with
  `process_vm_readv`, writes the destination register, advances pc by 4 and
  **returns without delivering the signal**.
* The prebuilt binary had two extra gates that the patch text does not show
  (disassembled at `processSignal+0x6f4/0x7a0`): the fault address's top byte
  must be exactly `0xc0`, and `/proc/<pid>/comm` must contain `SpringBoard`.
  So only SpringBoard's Swift tagged-pointer loads were emulated; every other
  process (backboardd, lsd, configd_sim, runningboardd, launchd_sim) fell
  through to guest signal delivery.
* Binary patch (backups `darlingserver.orig-prealltbi`): NOP the
  `b.ne` at `__TEXT+0xc6a54` (top-byte gate) and the `cbz` at
  `__TEXT+0xc6af8` (SpringBoard gate). `darlingserver` md5 is now
  `f831338bb087783c3b096a87f0e2e925` (both the live work copy and
  `.simuweb-x86/unkernel`). `sendSignal`'s SIGABRT skip is still present.
* Result (`artifacts/live-node-alltbi-200.log`): for the first time the
  service graph stayed up through all six 10 s holds — `backboardd`
  (swapchain 1206x2622), `runningboardd`, `cfprefsd`, `metalhostd`, `lsd`
  (xpcproxy) and SpringBoard were all alive in the final `ps`; no
  `launchd_sim killed by signal 6` in the boot timeline. `frames=0`, ring
  `471040`. The traced SIGSEGVs are now backboardd's own Swift metadata loads
  (`pc=0x1c1821770`, fault top byte `0xc0`), which the widened emulation
  handles instead of delivering them.
* configd_sim and lsd still crash-loop with SIGSEGV. Their logs show
  `MALLOCSHIM-PTHREAD-KILL-ABRT` immediately followed by
  `MALLOCSHIM-BRK-SKIP` and then death, i.e. an abort was suppressed and the
  process continued into an invalid state. The next diagnostic build adds a
  frame walk in the `pthread_kill` interposer (`MALLOCSHIM-ABORT-BT`) to
  reveal the abort site.
* This run sampled SpringBoard's main thread in dyld_sim
  (`__TEXT+0x3dfac`, `state=R`, single thread, `rchar` flat) after it had
  mapped most frameworks. The following long hold tested whether it would
  reach its first CoreAnimation commit (`simfb: frame`).

### Long hold with all-process TBI and zero frames

* `artifacts/live-node-alltbi-long.log` (`LIVE_SECS=400`, `LIVE_HOLD=600`)
  completed in 838.3 s. `launchd_sim` exited with `LAUNCHD_RC=134` after
  SIGABRT. SpringBoard survived through holds 1–7 and was gone by hold 8.
* SpringBoard's 5824-byte stderr snapshot ends at
  `simshim: hooked IFConcreteImage ICRIconLayer` followed by four
  `MALLOCSHIM-WQ-NEW` thread records. `SBWATCH` reports the same size at
  poll indices 80–460. The watcher reads the last copied snapshot, which
  persists across process exit. `rchar` rose from 614015 to 7603832 across
  the live captures. A ~380 s process stall remains unverified. `frames=0`,
  ring 471040 bytes.
* These markers motivated the diagnostic mallocshim build. It adds a 2 s
  `MALLOCSHIM-SAMPLE pc/lr/sp/fp` sampler for SpringBoard,
  `SIMUWEB_ICON_SOFT=1` in the synthesized guest environment, and
  `MALLOCSHIM-ABORT-BT` for the daemon aborts. The sustained stall and the
  suspected IconServices wait remain unverified.
* Handover for the next agent: `docs/LLM_HANDOVER.md`.

### Completed diagnostic run with all-process TBI

* `artifacts/live-node-diag1.log` (`LIVE_SECS=300`, `LIVE_HOLD=180`)
  reached `LIVE_NODE_DONE` at 341.5 s elapsed. Backboardd created the
  1206x2622 display and swapchain. The log
  contains zero `simfb: frame` lines. The pre-existing 471040-byte
  `$W7/simfb.ring` remained at sequence 1. `LAUNCHD_RC=134` and the
  console recorded a launchd_sim SIGABRT before the hold loop. SpringBoard
  (guest Linux PID 688) was present in holds 1–8 and absent in holds 9–18.
* Filtering `===SBWATCH===` to PID 688 shows SpringBoard's stderr reaching
  5845 bytes and ending after four `MALLOCSHIM-WQ-NEW tid` records. Both
  `MALLOCSHIM-ICON-HOOK` and
  `simshim: hooked IFConcreteImage ICRIconLayer` appeared. Neither
  `MALLOCSHIM-ICON-SOFT` nor `ICRIconLayer software` appeared, so
  fallback execution remains unverified.
* There were zero `MALLOCSHIM-SAMPLE` records. In
  `port/mallocshim/mallocshim.c`, `shim_libkernel_init` calls
  `build_environ` while `g_exe_path` is still empty. `augment_apple`
  populates the path later, so the SpringBoard-only environment check
  never adds `SIMUWEB_STALLSAMPLE` during the initial build. Populate
  the path first, then check that the sampler arms and SIGALRM reaches
  the handler.
* External `ptrace-pc` samples are available through hold 7. The hold-7
  main-thread PC `0x6ac0454d0` is Darling
  `libsystem_kernel.dylib+0x454d0` (`linux_syscall+0x8`). LR
  `0x6ac060fa0` resolves to `sys_csops+0x34c`. A separate `/proc` capture
  from the same hold showed `D` in `openat` (syscall 56). Holds 1–2 resolve
  to `mach_o::Header::forEachLoadCommand` in `dyld_sim`. Holds 3–5 land
  at `0x100007fab8` (`linux_syscall+0x8` in Darling dyld, with LR in
  `vch_resolve+0xec` and x8=437 for `openat2`). Hold 6 resolves to
  `_platform_strlen+0xc`, with LR in `objc::StringHashTable::tryGetIndex` in
  `dyld_sim`. `rchar` grew from 544954 at hold 1 to 5212127 at hold 7.
  These captures show loader progress and leave the sustained stall unlocated.
* `$W7/sb-snap/configd_sim.log` captured identical return-address traces for
  guest PIDs 68 and 126. The printed return addresses run from
  libsimshim's `shim_os_state_add_handler+0x20` (`0x50f000ebc`) through
  `os_state_add_handler` (`0x1cfc4b584`) and the libdispatch voucher path.
  The call at `0x1e674f3f8` reaches `__stack_chk_fail`, with return PC
  `0x1e674f3fc`. The canary mismatch branch at `0x1e674f340` targets the
  call. In the patched cache, the NOPs at `0x1e674f3f0` and `0x1e674f3f4`
  also let Mach error paths fall through to it. In the original cache those
  sites called terminating helpers for failure to register with logd and
  failure to make a memory port, respectively. The trace leaves the incoming
  edge unresolved. `__stack_chk_fail` calls libsystem_c's abort path from
  `0x1c821eb70` (return PC `0x1c821eb74`). The observed
  sequence is `MALLOCSHIM-PTHREAD-KILL-ABRT`, the backtrace, then
  `MALLOCSHIM-BRK-SKIP`. Launchd records SIGSEGV for both PIDs.
* `$W7/sb-snap/lsd-fd2.log` was empty. `===LAUNCHDLOG===` records failed
  lookups for `com.apple.containermanagerd.system` from lsd (PIDs 64 and
  129) before their SIGSEGV exits. The lookup is a lead, and the lsd abort
  caller remains unknown.
* The dserver log recorded a procmem read returning EFAULT for logd
  (process 682, address `0x508082ae0`).

### December 6 sampler fix and semaphore capture

* `shim_libkernel_init` now reads the executable path from `apple` before
  building the guest environment. The verified build is in the repo mirror
  (`mallocshim.dylib` md5 `8165e00ece3954f9a68dd6126958c4e4`). The test
  used `/tmp/simuweb-diag2.TuKZXb`, preserving the original `$W7` snapshots.
* `artifacts/live-node-diag2.log` reached `LIVE_NODE_DONE` in 340.2 s.
  `launchd_sim` exited 134 before hold 1. SpringBoard PID 687 was present
  through hold 8 and absent at hold 9. Backboardd opened its swapchain.
  No `simfb: frame` appeared and the ring sequence remained at 1.
* The SpringBoard snapshot has `MALLOCSHIM-SAMPLE-ARMED` and nine PC
  samples. The last three show `pc=0x6ac0454d0` (`linux_syscall+0x8`) and
  `lr=0x6ac08ce10` (`dserver_rpc_hooks_receive_message+0x44`). Hold 7
  confirms Linux `recvmsg` (212) on FD 1023, with return address
  `0x6ac0a3d08` (`dserver_rpc_explicit_semaphore_timedwait+0x140`) in the
  caller frame. These samples were taken after launchd exited. The
  higher-level caller and whether the same RPC remained pending are open.
  The two soft-icon invocation markers were absent.
* A standalone Mach semaphore probe using the same runtime and shim
  returned `KERN_OPERATION_TIMED_OUT` (49) for a 500 ms wait in 502.2 ms.
  See `artifacts/live-node-timedwait-probe.log`.
* `artifacts/live-node-sampler-fixture.log` recorded 900 distinct UIKit
  fixture frames in 30.0 s at 30 FPS, with tap response of 82.7 ms and ring
  sequence 900. The fixture emitted zero sampler markers.
* The separate `live-node-launchd-abort-probe.log` records the launchd
  child killed by signal 6. The outer wrapper reached its SIGKILL
  timeout and reported 137. The child's Linux ELF core notes identify
  `mldr` PID 34, `SIGABRT`, `SI_TKILL`, and sender PID 34 in the guest
  namespace. The crashing thread's PC maps to glibc at `+0x21ae0`.
  The initial capture retained the notes and mappings. Its stack is
  outside the captured prefix.
* `artifacts/live-node-launchd-stack-probe.log` reproduced the SIGABRT.
  The repeat capture preserved the native stack in
  `/tmp/simuweb-sampler-fixture.umBZVV/launchd-stack.285.stack`. The first
  native return address is `mldr+0x76d0`, following the call to glibc
  `abort` at `mldr+0x76cc` in `darling_thread_entry`. There are two
  incoming edges to this abort. The saved register state rules out the
  later check-in edge, which loads the nonzero thread-start argument into
  `x24` and clears `w20`. The crashing thread still had `x24=0` and a
  nonzero `x20`. This places the failure on the earlier
  `__mldr_create_rpc_socket` edge. That helper returns `-1` on socket,
  descriptor placement, `fcntl`, or bind failure. Its failing operation
  and errno remain open.

### December 6 descriptor and allocation changes

* With a 4096 soft descriptor limit, `live-node-launchd-nofile-probe.log`
  and `live-node-launchd-nofile-long.log` reached the 240 s and 400 s boot
  timeouts with `LAUNCHD_RC=137`. Neither recorded a launchd SIGABRT or
  a SpringBoard frame. The long run started with no ring and ended with
  no ring. At the end of the shorter boot, launchd had 115 open descriptors,
  including 70 numbered 1024 or higher. The native launchd harness now
  raises a lower soft limit to 4096 before starting Darling.
* The 240 s run logged a SpringBoard SIGSEGV at `pc=0x1dd6ddf10`
  (`libsqlite3.dylib+0x81f10`). The instruction is `ldr w14, [x13]` and
  its fault address is `0x344f6203e0`. The longer run also recorded a
  SpringBoard instance exiting with SIGSEGV. The connection between the
  SQLite fault and the allocator remains unverified.
* A host test with eight threads calling `bump()` reproduced 309950
  overlapping ranges in 400000 allocations. The shim now reserves offsets
  with atomic compare-and-swap and publishes initialized regions atomically.
  Three equal stress runs saw zero overlaps. Page alignment, oversized
  allocation, and overflow checks passed. The allocator uses baseline
  ARMv8 atomics so early guest allocation can run before signal delivery
  is available.
* The experimental allocator build (`05e003b213a927488ed4ce1f1a348bf4`)
  passed the 900-frame UIKit fixture at 30 FPS with an 85.6 ms tap response.
  `artifacts/live-node-allocator-nofile.log` recorded a launchd SIGSEGV
  (`LAUNCHD_RC=139`) before SpringBoard started. The allocator experiment
  was removed from the live build. The repo mirror uses the sampler-only
  build (`8165e00ece3954f9a68dd6126958c4e4`). The experimental source is
  preserved as `/tmp/simuweb-bump-probe.sWqoEL/mallocshim-atomic.c`.
* The final normal-runner check (`artifacts/live-node-sampler-nofile.log`)
  used the deployed sampler build. It reported `LIVE_LAUNCHD_NOFILE=4096`,
  reached its 175 s boot timeout with `LAUNCHD_RC=137`, and finished in
  210.0 s. SpringBoard survived both holds with the sampler and icon hook
  active. Backboardd made the 1206x2622 swapchain. The fresh ring path
  remained absent and the run produced zero `simfb: frame` records.

### December 6 SQLite allocator compatibility and live trace

* `libsqlite3.dylib+0x81f10` resolves to `sqlite3HashInsert+0x4fc`.
  `artifacts/live-node-sqlite-zone-control.log` reproduces the same PC and
  LR with the prior shim. SQLite's `xSize` returned zero for each probed
  allocation while the shim's `malloc_size()` reported the requested size.
  Apple's SQLite defaults to a custom malloc zone in this guest. Its
  `sqlite3MemSize` calls that zone's size callback directly, while the
  shim redirects allocation to its own heap.
* The shim supplies `SQLITE_MALLOC_ZONE=default` when the guest has not
  selected a zone. The fixed probe reported matching sizes from 16 through
  65536 bytes, inserted 12000 rows, and created and counted 128 tables.
  See `artifacts/live-node-sqlite-zone-schema.log`. The same build
  (`mallocshim.dylib` md5 `3f875e4cc0dd093c616e2c1283e5168a`) passed the
  UIKit fixture with 900 distinct frames at 30 FPS and an 86.9 ms tap
  response. See `artifacts/live-node-sqlite-zone-fixture-retry.log`.
* `artifacts/live-node-springboard-crash-trace.log` captured a separate
  SpringBoard crash while launchd was still alive. Its native stack ran
  through `__os_trace_dylib_or_main_executable_was_loaded`,
  `firehose_client_reconnect`, and `__stack_chk_fail`. The prior patched
  Mach error paths and the canary mismatch branch all reach the same
  call. The native source of the Mach error still needs confirmation.
* `artifacts/live-node-springboard-sqlite-zone.log` reached the harness's
  420 s timeout (`LAUNCHD_RC=137`) and ended in 461.6 s. SpringBoard
  job PID 69 exited with the same firehose stack, and replacement PID 307
  was present at the two holds. Live samples from the replacement
  showed dyld path resolution and load-command iteration with launchd
  alive. Backboardd opened the 1206x2622 swapchain. No present or ring
  appeared in either boot.
* The native pass check requires a numbered `simfb: frame` record and a
  nonzero ring sequence for the live path. The directly run UIKit fixture
  retains its existing frame-count check.

### December 6 memory-pressure crash and SpringBoard relaunch analysis

The handoff's zero-frame reproductions were being confounded by a missing
per-device file. `$W7/device-a64/data/var/run/memory_warning_simulation` was
absent (the clean `.simuweb-x86/unkernel` payload ships it as an empty file).
`SIMULATOR_MEMORY_WARNINGS` points at it. libdispatch's
`_dispatch_ios_simulator_memorypressure_init` (`libdispatch+0x280a0`) opens the
path; when the open fails, its cold error handler at `libdispatch+0x3a86c`
reads `*__error()` via `pthread_getspecific(1)`. In this guest that TSD slot
returned `0x407`, so `ldrsw x8,[x0]` at `libdispatch+0x3a87c` faulted with
`signal 11 fault=0x407`. `artifacts/live-node-exit-trace3-faults.log` records
the dserver trace and the stack through libdispatch's dispatch-callout frames,
and the process died after creating only two dispatch workqueues. Backboardd
sat in a futex (`__linux_futex_reterr`) at the same point and never created a
display.

With the file restored, `artifacts/live-node-exit-trace4.log` reached
`simfb: display 1` and `simfb: swapchain 1206x2622 mode 2 display 1`, then
reproduced the target: `com.apple.SpringBoard [60]` exited with `exit(0)` at
10:07:17 and launchd restarted it as `[351]`, which was alive at both holds.
`artifacts/live-node-exit-trace6-fresh.log` used a fresh workdir (repo install
+ `$W7/device-a64`) and did **not** exit; `live-node-exit-trace5.log` ran on the
post-exit workdir and also did not exit. The relaunch is therefore a one-time
recovery step, correlated with first-boot DataMigration
(`com.apple.datamigrator` INIT at 10:06:16, `migrationpluginwrapper` at
10:07:22) and/or with a workdir that holds crashed-SpringBoard state, not a
persistent blocker.

The caller could not be one of SpringBoard.framework's two direct `_exit`
sites: the run that reproduced the exit used a shim that interposed `_exit`,
and it logged no `MALLOCSHIM-EXIT-CALL`. Those sites are the language-relaunch
block (`SpringBoard.framework+0xa5ac`, which compares `NSLocale
preferredLanguages` with `_SBBootLanguages`) and
`-[SBDisplayItem protobufRepresentation]` → `protobufDisplayItemTypeFromType`
(`+0x123b6c`, the plus/App-Library/dashboard assert path). The
`SpringBoard.app` stub's entry is a tail branch to `_SBSystemAppMain`, and the
framework imports no `exit`; a return from `_SBSystemAppMain` reaches the CRT's
`exit(0)`. The source now interposes `exit`, `_exit` and `_Exit` and logs the
exiting thread's return address, frame chain, and every thread's
pc/lr/sp/fp (`MALLOCSHIM-EXIT-*`); it will name the path if the relaunch
recurs. `scripts/run-live-node.mjs` now creates the missing
`memory_warning_simulation` file before boot.

The shared-cache `firehose_client_reconnect` (libdispatch `+0x2b200`) has five
failure exits, not one: `+0x2b3bc` (`mach_port_construct`), `+0x2b3dc`
(first `mach_make_memory_entry_64`, the only one patched), `+0x2b3f4` (second
memory entry), `+0x2b3f0` (`firehose_send_register`), `+0x2b404` (invalid
buffer size), plus the canary mismatch at `+0x2b340` →
`__stack_chk_fail`. If a firehose crash reappears, all five sites need routing
to the native `mov w23,#-1; b +0x2b314` return, not just `+0x2b3dc`.

All five are now patched: the `DISPATCH-ASSERT-SKIP` loop NOPs those calls and
the shim accepts either the original BL or the NOP and writes
`b 0x2b4c0`. `artifacts/live-node-long-boot2.log` and
`artifacts/live-node-configd-fix.log` log
`MALLOCSHIM-FIREHOSE-FALLBACK 0x...5`.

### configd host-store crash (fixed)

After the firehose NOP fall-through was fixed, configd_sim still died in
`load_SimulatorSupport`: it sets
`kSCDynamicStoreUseHostServer = kCFBooleanTrue`, calls
`SCDynamicStoreCreateWithOptions`, and Darling has no host
`com.apple.SystemConfiguration.configd`, so the store is NULL and
`assert(store_host != NULL)` is followed by a NULL dereference. The shim now
patches `configd_sim+0x29760` from `0xf9453908` (load
`kCFBooleanTrue`, GOT `+0xa70`) to `0xf9453508` (load `kCFBooleanFalse`, GOT
`+0xa68`), so configd creates a local store. Verified in
`artifacts/live-node-configd-fix.log`: **0** `configd_sim` SIGSEGV exits
(previously 16 per 900 s run), display still `simfb: display 1`. lsd still
crashed 15 times; its stderr path was added and a trace run is in flight
(`artifacts/live-node-lsd-trace.log`).

### lsd container-URL crash (root cause found)

With `StandardErrorPath=/dev/shm/com.apple.lsd.log` on the lsd job, the guest
shim finally captured the crash (`artifacts/lsd-crash-trace.log`):

```
simshim: exception name: NSInternalInconsistencyException
simshim: exception reason: Error getting container url (XPC_INVALID_REPLY)! Cannot continue.
  -[_LSDefaults systemContainerURL] -> _LSServerMain+0x198
MALLOCSHIM-CRASH sig=11 pc=0 ... fault=0
```

LaunchServices' `_LSDefaults systemContainerURL` asks the container manager
over XPC, gets `XPC_INVALID_REPLY`, throws `NSInternalInconsistencyException`,
and the exception unwind dies (`pc=0`). The staged job set never loaded
`com.apple.containermanagerd.system` (nor the agent), which explains the
earlier launchd lookup failure. The runtime has both plists and binaries
(`/usr/libexec/containermanagerd_system`, `/usr/libexec/containermanagerd`).
They were added to `com.simuweb.loaduser` before lsd in the work copy and
`$W7`; the validation run is `artifacts/live-node-containermanagerd.log`.
Note `launchctl -S` is for agents, so the system daemon is loaded through the
root/system `loaduser` job, not a separate `-S System` job.

The first attempt (adding both plists to `com.simuweb.loaduser`) only enabled
the labels; lsd still got `failed lookup: com.apple.containermanagerd.system`.
Loading `com.apple.containermanagerd.system.plist` as a **system-domain
`RunAtLoad` job** in `device-a64/LaunchDaemons` (the bootstrap plist `Paths`
list) worked: `containermanagerd_system --runmode=privileged ...` reached
`INIT` and the failed lookups dropped to 0. The lsd error then changed to
`Error getting container url (WRITE_METADATA_DICTIONARY)! Cannot continue.`
— the daemon is reachable but its metadata write fails on the 9p device data.
`run-launchd-boot.sh` now mounts tmpfs over
`device-a64/data/Containers` and `device-a64/data/Library/MobileContainerManager`
before launchd starts, so container metadata is written on a local filesystem.
Validation: `artifacts/live-node-cm-tmpfs.log` (in flight).

Evidence: `artifacts/live-node-exit-trace3-faults.log` (fault trace),
`artifacts/live-node-exit-trace4.log` (exit reproduced, display up),
`artifacts/live-node-exit-trace5.log` (post-exit state, no relaunch),
`artifacts/live-node-exit-trace6-fresh.log` (fresh state, display up, no
relaunch). Workdirs: `/tmp/opencode/simuweb-w7cfg.20453` (mutated) and
`/tmp/opencode/simuweb-fresh.21586` (fresh).

### December 14–15: real SpringBoard frame (minimal scene) and full Home Screen run

The live SpringBoard path is no longer at zero frames. Experiments 194–204
(`experiments/2026-12-07-cm-crash/README.md`) reached a real SpringBoard app
frame:

- `artifacts/real-springboard-ring.sfbr`: SFBR v2, 1206×2622, stride 4864,
  4 slots, 51,023,872 bytes, **seq=106**.
- `artifacts/real-springboard-frame.png`: 1206×2622, regenerated byte-identical
  from the ring (`scripts/simfb-ring-to-png.py`), showing SpringBoard's real
  240×240 pt (720×720 px at 3×) animated window on black.
- Backboardd logged `simfb: frame 1 1206x2622 (display 1)`; the ring path on
  9p works via the SimFramebuffer anonymous-ring + `pwrite` mirror.
- The Dec 14 run had 0 `CXA-THROW`, 0 `MALLOCSHIM-CRASH`, ~16–17 threads and
  1.3–1.4 GB RSS, and the ring advanced (seq 40 → 106).

This is the **real SpringBoard process, scene and CA commit path**, but in
**minimal-scene mode**: the minimal scene hook skips
`_finalizeStartupAfterScenesDidConnect:` and `_initializeDeferredItems`, so the
Home Screen, icons and deferred startup items are not yet built. Full Home
Screen remains blocked by the `iconservicesagent` SIGILL + icon exception loop.

The Dec 15 full-stack experiment (`run-207` then `run-208`:
`MTLCompilerService` staged + LaunchServices database on tmpfs + 90-minute
budget) gives the LaunchServices rebuild scan enough time to finish and adds
`icl-timing.dylib` to `lsd`. Run-207 exposed a harness bug: `start-mtlvk`
defaults `MTLVK_IDLE_EXIT=120`, so mtlvk exited ~2 minutes in, long before
SpringBoard starts at 600 s, leaving the icon/CoreAnimation path without
Metal. `scripts/run-live-node.mjs` now exports `MTLVK_IDLE_EXIT=7200`
(override with `LIVE_MTLVK_IDLE_EXIT`) and `run-208` reruns the same 5400 s
configuration with mtlvk kept alive (`LIVE_WORK=/tmp/opencode/simuweb-full.5`,
`LIVE_CACHE_IMG=/tmp/opencode/cache-patched.img`, `LIVE_CACHE_RW=1`,
`LIVE_CACHE_PATCH=1`, `LIVE_MTLVK_SERVER=1`,
`LIVE_STAGE_GPUCOMPILER=1`).

### December 15: LaunchServices store blocker for full Home Screen

Run-208 reached the known full-stack SpringBoard exception loop:
`NSInternalInconsistencyException: Got nil for _systemAppInfo.` from
`-[SBApplicationController initWithTelephonyStateProvider:]`, while
`SIMUWEB-SB-LS` logged `bundleURL = (nil)` for `com.apple.springboard`,
`com.apple.mobilesafari`, `com.apple.Preferences` and `com.apple.mobiletimer`.
Root cause: the work tree's `device-a64/data/var/db/lsd` was empty, so lsd had
no seeded LaunchServices store. The helper dylibs (`ls-domain`,
`ls-skip-seed`, `ls-serverdb`, `sb-ls-log`, `icl-timing`, …) are rebuilt into
the seed again (Dec 15 13:48); the attempted default-domain + skip-seed config
(run-209) still returned empty proxies because the forced skip-seed path does
not populate the client working store. Isolated honest-path runs (210a/b)
showed lsd does seed a fresh 4.1 MB csstore pair on tmpfs, but SpringBoard
started before seeding finished. Run-210c (loader interval 600 s, system
domain, genuine iPhone 17 simulator store as input, capture of the seeded
tmpfs store) is in flight to test the after-seeding startup.

### December 15: genuine LaunchServices seeding path

- `SIMUWEB_CSSTORE_LOG` is a trap in the live stack: `csstore-log` sends
  `isSeeded` to `_LSDatabase`, which throws `unrecognized selector` under
  Darling and loops lsd. Keep it off.
- `installd` is staged again (`com.apple.mobile.installd.plist` in loaduser,
  15:11), so lsd's scan now creates real app containers and records.
- Native CoreSimulator can boot a temporary iOS 27.2 device headlessly in
  ~25 s; its post-boot LaunchServices store (8.65/8.45 MB) was saved to
  `/tmp/opencode/seedstore-native2` and the temp device deleted.
- Run-210g (`/tmp/opencode/simuweb-ls.7`) on the honest path scans 180 bundles
  (`scan-end=180 ok=1`) then localizes extension bundles; SpringBoard parks on
  the normal `gSessionLock` (`0x22e452f70`) waiting for `__LSCopyServerStore`.
  The guest timeout was paused so seeding can finish.
- Run-210h (`/tmp/opencode/simuweb-ls.8`) tests the native store with
  skip-seed + `ls-serverdb2` for a fast populated store.

### December 15: LaunchServices fixed with a Darling-native seeded store

- Filtered honest seeding (210n: `.appex` dirs hidden via guest tmpfs mounts,
  all apps kept) produced a Darling-native seeded store: 5,808,128 B
  `System-com.apple.LaunchServices-…csstore` + 5,769,268 B `SystemDataOnly…`
  (captured in `/tmp/opencode/lsdb-seeded-noappex/`). Scan: 180 bundles in
  ~5 min.
- Run 210o with that store: lsd posts=1, scan=0; SpringBoard `SIMUWEB-SB-LS`
  probes resolve real `bundleURL`s (`SpringBoard.app`, `MobileSafari.app`,
  `Preferences.app`), no `_systemAppInfo` exception.
- `shim_csg` diagnostic crash (`container_error_get_type(7)`) fixed with a
  `page_mapped(e)` guard; rebuilt mallocshim. Run 210p tests the fixed shim
  from boot.

### December 15 run-210p: past `_systemAppInfo` into SpringBoard startup

With the restored seeded store and the `shim_csg` guard, SpringBoard resolves
real LaunchServices proxies and continues past `SBApplicationController` /
`_systemAppInfo` into the rest of `applicationDidFinishLaunching` (`accountsd`,
`carkit`, managed configuration, local configuration-profiles system group),
with 0 exceptions and 0 crashes at 17:46 UTC. It is still running toward the
Home Screen / first frame.


### December 15 evening: display link fix, signal deadlock, allocator findings, run-210y

- `port/displaylink/displaylink.m`: added `preferredFrameRateRange` (`CAFrameRateRange`)
  and `highFrameRateRequirement` to `SimuDisplayLink`; SpringBoard's
  `SBUIPreciseClockTimer` no longer throws `unrecognized selector
  preferredFrameRateRange` on its display-link tick. Rebuilt
  `port/displaylink/displaylink.dylib` and seed copy.
- `port/mallocshim/mallocshim.c`: `build_environ` hardcoded
  `SIMUWEB_STALLSAMPLE=1` for SpringBoard, arming `alarm(2)`; `alarm_handler`
  called `getenv` from signal context and deadlocked on the libSystem
  environment lock (stack: `libsystem_kernel ___ulock_wait` ->
  `libsystem_platform __os_unfair_lock_lock_slow` -> `libsystem_c` ->
  `mallocshim alarm_handler` -> `libsystem_c getenv`). Removed the forced
  `SIMUWEB_STALLSAMPLE` and cache the sampling mode before `alarm(2)`.
- Allocator recycling experiment (`SIMUWEB_MALLOC_RECYCLE`): added size-class
  free lists (16 B..4 MB classes), lazy environment check, self-LDAPR patch,
  baseline `LDAR` in `in_heap`, and heap growth/stat counters. Reuse worked
  (68% at 1M allocations, 85% at 2M in SpringBoard), but on the live path
  appprotectiond ballooned past 2 GB with recycling on and AppProtection
  queries failed. Recycling is now **opt-in** and disabled in the seed
  (`SIMUWEB_MALLOC_RECYCLE=0`); with it off appprotectiond stays ~223 MB.
- NSXPC failfast probe: a `SIMUWEB_NSXPC_NIL` proxy stub was tested for
  `com.apple.appprotectiond.read`; returning `nil` or zeroed replies caused
  AppProtection Swift traps/crashes, so `SIMUWEB_NSXPC_NIL` is cleared and the
  real appprotectiond path is used.
- Shared seed has the MTLSimDriver `xpc_dictionary_set_mach_send(port=0)`
  interpose/GOT patch (from the parallel session) plus the display-link,
  alarm, TBI guard and NSXPC changes. Run-210y (`/tmp/opencode/simuweb-ls.25`,
  `run-210y-recycleoff.sh`) is in flight with seeded LS store, StartInterval
  120, recycle off and the MTLSIM patch.


### Late evening: MTLSimDriver code patch, 250us poll, dlopen interposer, NSBundle fallback

- Run-210ad (`/tmp/opencode/simuweb-ls.30`, shim md5
  `17d35b08ea043b3c05221bdf8ad5b41b`) proved the remaining iconservicesagent
  crash is still `pc=0x1c0109540` (`_xpc_release(NULL)` in libxpc) with
  `lr=0x80e001ac0`, from `MTLSimDriver ___43-[MTLSimDevice
  newSharedEventWithMachPort:]_block_invoke` tail-branching at 0x6c98 into
  the `xpc_dictionary_set_mach_send` stub with port 0. Its shim only patched
  GOT slots, which Darling's dyld rebinds / never applies to the late-loaded
  image.
- Shared source (new7–new9, seed md5 `e74f1e131e8737a80795219465cc946b`,
  138,952 B) adds fixed-signature MTLSimDriver detection and direct code
  patches at `base+0x6a10` (`bl`) and `base+0x6c98` (`b`) to a nearby RWX
  trampoline loading `shim_xpc_set_mach_send`; GOT preservation remains as a
  fallback. Run-228/full.17 logs `MALLOCSHIM-MTLSIM-SEEN`,
  `MALLOCSHIM-MTLSIM-CODEPATCH` and `MALLOCSHIM-MTLSIM-GUARDSPAWN` in
  SpringBoard.
- New10 (`/tmp/opencode/mallocshim-new10.dylib`, md5
  `68c23f6b057bcc9129d545be10227017`) adds: a `dlopen` interposer that calls
  `patch_mtlsim_existing()` immediately after the real `dlopen` returns; an
  incremental 250 us MTLSim poll (replacing the 1 ms→100 ms gap); and
  stub-byte detection before scanning image names.
- New11 (`/tmp/opencode/mallocshim-new11.dylib`, md5
  `122f677374a0910bc61423e6d1344c4b`) adds NSBundle hooks for
  `pathForResource:ofType:` and `URLForResource:withExtension:`: logs
  `MALLOCSHIM-NSB-PATH/URL`, and if a returned `metallib` path is nil or
  missing, swaps `/runtime` / `/Volumes/SystemRoot/runtime` prefixes and
  retries (last resort `/runtime/.../RenderBox.framework/<res>.<ext>`).
  Purpose: diagnose/fix RenderBox's intermittent `unable to find
  default.metallib in %s` abort.
- Run-210af (`/tmp/opencode/simuweb-ls.30`, `run-210af-nsb.sh`, host runner
  PID 49368, cache `/tmp/opencode/cache-ls210ae.img`, log
  `run-210af.log`) is the fresh full-stack test with new11. Verified state at
  23:02 UTC: launchd_sim/containermanagerd_system booting; waiting for lsd,
  SpringBoard, iconservicesagent, then Home Screen frames / `simfb.ring`.


### December 16 00:03: xpc_release(NULL) guard, cross-process IOSurfaces, NSBundle hook fix

- Shared source (new10 in parallel run-229) identified the real MTLSimDriver
  crash path: `newTextureWithDescriptor:iosurface:plane:` / function-variant
  blocks tail-call `_xpc_release(NULL)` (stub 0x24a14 / GOT 0x45900) with LR
  still `dispatchOperationWihReply+0x90`. Added `shim_xpc_release` interpose
  and MTLSim GOT `0x45900` patch/guard; run-229 iconservicesagent survived
  Metal startup with `MALLOCSHIM-XPC-RELEASE-NULL` and no crash.
- Run-229's next blocker was `MetalSerializer` "IOSurface validation failed"
  in metalhostd because work tree `.19` still had `IOSURFACE_REMOTE_EMULATED=1`
  and no `com.x86sim.iosurfaced`. Run-230 (`.19`, started 23:41) added the
  staged `com.x86sim.iosurfaced.plist`, loaded it before metalhostd, and
  removed `IOSURFACE_REMOTE_EMULATED` from sim.env/launchd bootstrap. At
  00:03 iconservicesagent was alive, `iosurfaced` serving surfaces, metalhostd
  had 0 IOSurface-validation exceptions, and SpringBoard had spawned
  Spotlight; still no `simfb.ring` frame.
- Our run-210ag (new12 diagnostics) isolated two issues in the experimental
  NSBundle hook: (1) `shim_ns_cstr` sent `UTF8String` to NSURL results,
  causing an exception loop; fixed with kind-aware NSString/NSURL conversion;
  (2) forcing `default.metallib` for optional `archive.metallib` lookups caused
  a RenderBox/MTLLoader assert `Target device architecture is nil`. RenderBox's
  own `default.metallib` lookup already returns the correct
  `RenderBox.framework/default.metallib` path; archive must remain nil.
- New14 (`/tmp/opencode/mallocshim-new14.dylib`, md5
  `06d5f182707c08f2ad56603bb0277a86`) merges shared xpc_release guard + 250us
  MTLSim poll + Dlopen interposer + safe NSBundle metallib logging (fallback
  only for `default`/`binary`, never archive). Work tree `.30` also received
  the iosurfaced plist/bootstrap/sim.env changes. Run-210ah
  (`/tmp/opencode/simuweb-ls.30`, `run-210ah-merged.sh`, host PID 52854,
  cache `cache-ls210ah.img`) booted with lsd posts=1, scan=0 and SpringBoard
  starting at 00:03 UTC. Next: verify iconservicesagent RenderBox/Metal path
  with xpc_release guard + cross-process IOSurface, then Home Screen / ring.


### December 16 00:53: Metal.framework on-disk binary + 9p runtime overlay

- Parallel run-230/231 found the next full Home Screen blocker:
  `Metal.framework/Metal` is cache-only in the 27.2 runtime, so launchd_sim
  never registers `com.apple.MTLCompilerService`; icon/Home Screen Metal
  pipeline compilation gets `com.apple.MTLCompilerService -> connection
  invalid` (63+ in full.20/run-231). `LIVE_STAGE_METAL=1` staged the extracted
  4,027,112 B Metal binary via tmpfs before boot, but launchd_sim did not see
  it in its namespace/registration (full.20 still 63/63 failfast).
- Our isolated runner now serves the extracted Metal binary through the
  kernel's `/runtime` nodeFs mount: intercepted exact guest path
  `/System/Library/Frameworks/Metal.framework/Metal` (getattr/readdir/open)
  and backed it with `/tmp/opencode/metal-host/Metal` (md5 from
  `simuweb-full.19/Metal.framework.Metal`, 4,027,112 B). Guest check-files
  confirms `/runtime/System/Library/Frameworks/Metal.framework/Metal` is
  `cf fa ed fe` 4,027,112 B before launchd_sim startup.
- Run-210ah (new14, iosurfaced) reached didFinish + `SIMUWEB-DL-CALL` in
  SpringBoard with new14 MTLSIM-SEEN/CODEPATCH and no exceptions; its
  appprotectiond auto-kill threshold (170k pages) was too low and killed
  appprotectiond mid-call, stalling SpringBoard until restart; raised to 300k
  pages and it recovered to DL-CALL. Run was stopped at 00:51 to test the
  runtime Metal overlay.
- Run-210ai (`/tmp/opencode/simuweb-ls.30`, `run-210ai-metal.sh`, host PID
  61921, cache `cache-ls210ai.img`, new14 md5
  `06d5f182707c08f2ad56603bb0277a86`) boots with the Metal runtime overlay,
  iosurfaced plist/env changes, and new14 shim. Verified at 00:53 UTC:
  launchd_sim/backboardd/containermanagerd early boot, Metal binary visible
  from guest `/runtime`. Next milestone: launchd registers
  com.apple.MTLCompilerService, icon agent compiles/loads Metal, Home Screen
  commits, and backboardd emits `simfb: frame` / advancing `simfb.ring`.


### December 16 01:34: MTLCompilerService failfast bug + new15/run-210ak

- Full.21 (parallel run-232, nodeFs Metal overlay active from boot) reached
  icon/backboardd Metal stage: launchd_sim now logs `Service stub initialized
  for com.apple.MTLCompilerService` and `initialized endpoint after lookup`
  (the runtime Metal file makes launchd recognize the service), but every
  client still gets `com.apple.MTLCompilerService -> connection invalid`.
- Root cause in our shim: `SIMUWEB_XPC_FAILFAST` calls `xpc_service_missing`,
  which does a bootstrap lookup and immediately deallocates the returned port.
  For a multiple-instance XPC service bundle, that lookup creates the launchd
  service stub; our shim then treats a secondary lookup/failure as missing and
  returns `_xpc_error_connection_invalid` **without ever sending the real XPC
  message**, so launchd never spawns `MTLCompilerService` (no xpcproxy spawn
  in launchd.log; only Service stub lines + PG.
- New15 (`/tmp/opencode/mallocshim-new15.dylib`, md5
  `7face43195d22da872510e4f0c0cdb04`, 139,896 B) adds
  `xpc_failfast_allowed()` and exempts `com.apple.MTLCompilerService` from both
  sync and async failfast paths, letting the real send trigger launchd spawn
  of the compiler service.
- Our isolated runner uses the persistent nodeFs Metal overlay (timing
  experiment showed early getattr/open at t=21-29s; hiding after 90s made
  later Metal lookups fail with vis=false). Work tree `.30` shim updated to
  new15 and icon log cleared. Run-210ak (`/tmp/opencode/simuweb-ls.30`,
  `run-210ak-mtlfix.sh`, host PID 66054, cache `cache-ls210ak.img`) started
  01:34 UTC. Verified overlay file access at t=23s and launchd_sim booting.
  Next: icon agent connects to MTLCompilerService, compiles Metal shaders,
  Home Screen commits, and backboardd emits `simfb: frame`/ring.


### December 16 02:12: full-stack SpringBoard first real frame + black-frame watchdog fix

- Full.22/run-233 (parallel, new15 + nodeFs Metal overlay + iosurfaced) achieved
  the major milestone: **full-stack SpringBoard committed and presented its
  first frame**:
  - `com.apple.MTLCompilerService` XPC instances actually spawn via
    `xpcproxy_sim` (new15 failfast exemption fixed the lazy-service lookup).
  - iconservicesagent loaded RenderBox.framework/default.metallib and fell back
    from missing IconRendering.framework/binary.metallib to
    default.metallib (`MALLOCSHIM-NSB-URLFALLBACK`), with 0 crashes/exceptions.
  - backboardd logged `simfb: frame 1 1206x2622 (display 1)`; ring exists
    `/tmp/opencode/simuweb-full.22/simfb.ring` (51,023,872 B, SFBR, seq=3);
    `scripts/verify-live-frame.sh` reported
    `PASS simfb: frame 1 1206x2622 (display 1) ring_seq=3`.
- Frame 1 pixels are **black**: llvmpipe/vkmtl takes 2.4-9.2 s per 1206x2622
  frame, but SimFramebuffer's `present_watchdog` copies any present still
  waiting after 1 s ("present waited 1 s for the GPU (1 command buffers
  outstanding), copying anyway"). Ring stopped at seq=3 after 3 such early
  copies; SpringBoard then static (display link tick30 only once).
- Our next experiment (run-210al, `.30`, runner-ds, `run-210al-framepump.sh`)
  swaps in a private SimFramebuffer rebuilt from the seed source with the
  present watchdog raised from 1 s to 20 s, plus a SpringBoard commit pump
  (private skip-orb-prewarm.dylib toggling a 2x2 alpha overlay every 500 ms
  after applicationDidFinishLaunching) to force repeated CoreAnimation
  transactions so completed nonblack frames keep publishing to the ring.
  Shims: new15 `7face431...`, cache `cache-ls210al.img`, host PID 67685
  started 02:13 UTC.
