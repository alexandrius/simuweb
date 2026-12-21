# Handover — real SpringBoard `simfb: frame` under unkernel/WASM

> **Fresh-start handover (current): `docs/HANDOVER_FRESH_INSTANCE.md`.**
> Use that file for the current state and next steps; this file is the long
> chronological handover.

_Last updated: 2026-12-13. Read this before touching anything. The
chronological log is `docs/LLM_HANDOVER_NEXT.md`; the experiment record for
this session is `experiments/2026-12-07-cm-crash/`.

## Latest (2026-12-13) — run-148 invalid (no display); launchd payload restored; run-149 retest

Run-148 was intended to test the tmpfs `WatchPaths` speedup. It is **invalid**:
the display never appeared, so `/dev/shm/display-ready` was never created and
the watch was never exercised. The launchd log has **0** `launching: watch`
and 9 `launching: interval`; the first loader interval ran at 20:35:11 and
SpringBoard was spawned at 20:35:32 by that fallback. `simfb: display` and
`simfb: frame` counts were 0, `simfb.ring` was absent, and `backboardd.log`,
`sb-root.log`, `loaduser.log`, and `loadspringboard.log` were empty.

Root cause: the live work tree had lost the core launchd payload during the
earlier pruning. `device-a64/LaunchDaemons` had only the two simuweb jobs (no
`com.apple.backboardd.plist`, `com.apple.containermanagerd.system.plist`, or
`com.apple.syslogd.plist`), and the staged directory held only the locally
modified plists. `com.simuweb.loaduser` therefore loaded a session without
backboardd/runningboardd/cfprefsd/lsd/etc.; no display was created. The 600 s
loader fallback started SpringBoard anyway. With no displays, the
`[matchDisplays count] > 0` / `[displays count] > 0` assertion path produced a
signal-11 loop:

```
pc=0x1c08e0430 Foundation,   fault=0x40000030114b87f0 (TBI-tagged CFString)
pc=0x1c1821770 libswiftCore, fault=0xc0000002222fb7c0 (Swift tagged pointer)
pc=0x1c007f290 libobjc objc_msgSend
  fault=0x6e756f6320737961 = ASCII "ays coun"
```

The ASCII fault is a substring of the FrontBoard display-count assertion, so
it is consistent with the no-display state, not with a new Home Screen
swizzle. `sb-snap/progress` stayed at `size=0 pid=7178 ring=0`. Do **not** use
run-148 as evidence about SpringBoard UI behavior or WatchPaths.

Restored from `.simuweb-x86/unkernel/device-a64/`:

- `LaunchDaemons/`: `com.apple.backboardd.plist`,
  `com.apple.containermanagerd.system.plist`, `com.apple.syslogd.plist`.
- `LaunchDaemons-staged/`: cfprefsd (both), configd_sim,
  containermanagerd, iconservices, logd, lsd, notifyd, runningboardd,
  simuweb.fixture, simuweb.loadmetal, x86sim.metalhostd.
- The live staged directory now has the union (25 plists); every one of the
  24 services listed by `com.simuweb.loaduser` is present.

`scripts/run-live-node.mjs` now self-heals **both** `device-a64/LaunchDaemons`
and `device-a64/LaunchDaemons-staged` from the seed on every run (missing
files only; locally modified files are not overwritten). This is in addition
to the earlier `kwbox`, `darling`, `darpath`, `sim.env`, and
`libexec`/`share` healing.

Run-149 result: the restored launchd jobs did bring up the user session
(backboardd, runningboardd, cfprefsd, lsd, notifyd, logd, configd_sim), but
there was still **no `simfb: display`** and no ring. The final missing piece
was the host-side display framework: the live `x86sim-payload` had been pruned
to 280 KB, and
`host/simfb/arm64/SimFramebuffer.framework/SimFramebuffer` was absent. The
seed has the complete 70 MB payload and the 62 KB framework binary.
Backboardd therefore could not create the simfb display. The 600 s loader
interval started SpringBoard (PID 7840) anyway; it stayed alive in a
Swift/TBI fault loop (`pc=0x1c1821770`, fault `0xc000000223f1eb90`;
`pc=0x25f18303c`, lr=pc, fault `0x13`) with no frame.

The full `x86sim-payload` was restored from the seed and added to the
`run-live-node.mjs` preflight; it now repairs the payload whenever
`SimFramebuffer.framework/SimFramebuffer` is missing.

Run-150 result: the full `x86sim-payload` **fixed the display**. Backboardd
logged `simfb: host framework loaded`, `simfb: SFBConnectionCreate`,
`simfb: display 1 1206x2622 (/Volumes/SystemRoot/work/simfb.ring)`, and
`simfb: swapchain 1206x2622 mode 2 display 1`; `/work/display-ready` exists.
The `display=0` in the final `LIVE_NODE` summary is the ring record count, not
the backboardd display.

The tmpfs `WatchPaths` still did not fire: **0** `launching: watch` and all
nine loader launches were `launching: interval`; SpringBoard started at the
600 s fallback. SpringBoard PID 4622 stayed alive with the display but
repeatedly faulted at `pc=0x1c1821770` (`libswiftCore`, tagged pointer) with
the same fault/SP and no `MALLOCSHIM-TBI-EMU` lines; no ring. The
`DSERVER_TRACE_FAULTS=1` trace handler appears to log and re-fault instead of
letting mallocshim complete the instruction.

Run-151 is the retest with two changes:

1. The existing `port/loadspringboard` helper is now the loader: it waits for
   `/Volumes/SystemRoot/work/display-ready`, sleeps 30 s, loads the staged
   SpringBoard plist once via `/bin/launchctl`, and writes
   `.springboard-loaded`. Because launchd prefixes `ProgramArguments[0]` with
   the runtime root, the harness bind-mounts a tmpfs over `/runtime/bin`
   containing the real `launchctl` and `loadspringboard`; the job is
   `/bin/loadspringboard`, `StartInterval=30`, no `WatchPaths`.
2. `LIVE_TRACE_FAULTS=0` (and `run-live-node.mjs` only sets
   `DSERVER_TRACE_FAULTS=1` for the literal `1`), so mallocshim's TBI handler
   receives the tagged-pointer faults instead of the dserver tracer.

Check:

```sh
cd experiments/2026-12-07-cm-crash
grep -E "loadspringboard:|MALLOCSHIM-TBI-EMU|simfb: display|SpringBoard" run-151.log | head -50
tail -5 /tmp/opencode/simuweb-full.5/sb-snap/progress
```

Run-151 result: the helper ran and waited correctly (`loadspringboard: start`,
`wait end ready=1`, `ready=1, loading SpringBoard`), and `launchctl exited 0`;
`.springboard-loaded` was written at 05:18:34. But **no SpringBoard PID or
ring appeared**: `sb-snap/progress` stayed `pid= ring=0` for the rest of the
run. Every later helper run saw `done=1` and exited immediately, so the run
idled until the 8500 s harness timeout. The `LIVE_TRACE_FAULTS=0`/TBI change
is untested because SpringBoard never ran.

Next: do not trust `launchctl load`'s exit 0; have the helper verify/start the
SpringBoard job (e.g. `launchctl start com.apple.SpringBoard`, or check for a
running `SpringBoard` process) and only then write the done flag. Alternatively
revert to the 600 s `/bin/launchctl` job, which is known to start SpringBoard,
and gate it on the display flag.

The display wait had a second bug: it grepped only
`/dev/shm/com.apple.backboardd.log`, while the staged backboardd job writes
`/Volumes/SystemRoot/work/device-a64/data/var/log/com.apple.backboardd.log`
(host: `/work/device-a64/data/var/log/com.apple.backboardd.log`).
`scripts/run-live-node.mjs` now checks both paths. The already-running
run-149 may still rely on the 600 s fallback; only a `launching: watch` line
proves the tmpfs watch. The restored backboardd writes its early
`MALLOCSHIM-*` initialization log to the data path; no `simfb: display` line
was present in the first minutes.

If the watch still does not fire, either replace the loader job with a
short-interval wrapper that checks `/Volumes/SystemRoot/work/display-ready`
before `launchctl load`, or keep the 600 s fallback and accept the fixed
delay; do not start SpringBoard before the display.

Disk cleanup (2026-12-13): removed the iPhone 12,1 firmware extract (14 GB
`nvme.1`), the 45 GB `provision.qcow2`, the 55 GB multicore x86Sim image, the
v64/v86 probe trees, the old x86Sim AppImages, the native QEMU Debian images
and `/tmp/opencode/native` + `/tmp/opencode/simuweb-native.1`. Kept the
verified 55 GB `ios-simulator-27.2-slim.qcow2` checkpoint and the 71 GB
`ios-simulator-27.2.qcow2` base image because they are simulator work. Free
space is ~98 GiB. The native track is paused and its images are gone; the
QEMU/HVF recipe above is still valid if it is resumed.

## Latest (2026-12-11 02:50) — SpringBoard reaches lock-screen init; appprotectiond.read blocks

Run-118 (deny four bulletinboard services, safe main-thread trace) got
SpringBoard all the way into lock-screen/cover-sheet setup. The diagnostic
breakthrough: the guest main thread runs on the high stack mapping
`ffffcf000-fffffc000` (sp ~`0xfffff04d0`), not the `0x6be…` mldr server stack.
Scanning that stack recovered:

```
SBSystemAppMain
 -[SpringBoard applicationDidFinishLaunching:]
  -[SBManagedDisplayWindowSceneDelegate scene:willConnectToSession:options:]
   -[SBLockScreenManager performDeferredInitialization]
    -[SBCoverSheetPresentationManager loadViewsIfNeeded]
     -[SBCoverSheetPrimarySlidingViewController loadView]
      -[SBCoverSheetSlidingViewController loadView]
       -[SBCoverSheetPrimarySlidingViewController _canShowWhileLocked]
```

Below those, the framework chain is AppProtection → CoverSheetKit →
UIFoundation → UIKitCore → Foundation → libxpc. The new trace named the
blocking send:

```
SIMUWEB-XPC-TRACE-SYNC name=com.apple.appprotectiond.read
```

`appprotectiond` is running but does not reply, so the absent-service
fail-fast does not apply. Run-119 added `com.apple.appprotectiond.read` to the
denylist; the deny fired and the main-thread trace moved to
`com.apple.cfprefsd.daemon`. `cfprefsd` is running (two instances) but does not
reply to SpringBoard's sync prefs call.

Run-120 added `com.apple.cfprefsd.daemon` and scoped the denylist to
SpringBoard via `SIMUWEB_XPC_FAILFAST_SELF_ONLY=SpringBoard`. The deny fired
64 times, but the main-thread trace had hit its 4000-line cap, so the next
service was unnamed. After ~44 min SpringBoard called `_exit(2)`; the shim's
exit backtrace shows a background ProactiveSupport/AppPredictionClient path
on a libdispatch thread, not the lock-screen main thread.

Run-121 tried two changes: the seen-set main-thread trace and
`SIMUWEB_IGNORE_EXIT2=1` (pthread_exit the ProactiveSupport/AppPredictionClient
`_exit(2)` caller). It regressed early: launchd_sim died with SIGSEGV
(`LAUNCHD_RC=139`, fault pc `0x544038544` in Darling `libsystem_kernel`, the
same signature as the dlsym experiment) before SpringBoard, and no
`MALLOCSHIM-EXIT-IGNORED` line was emitted. The exit-ignore was reverted.

Run-122 kept the **seen-set** main-thread trace and named 18 distinct services
(cfprefsd, metal.simulator.SpringBoard, runningboard, lsd.xpc,
appprotectiond.read, biome, systemstatus, carkit, AttentionAwareness,
mediaremoted, timers, bulletinboard, pluginkit, sleepd, …). SpringBoard still
called `_exit(2)` after ~39 min. The last log lines before the exit show
`com.apple.proactive.ActionPrediction.predictions` being initialized, then the
ProactiveSupport/AppPredictionClient backtrace.

Run-123 added the proactive service to the denylist and re-enabled
`SIMUWEB_IGNORE_EXIT2=1`. The ignore fired, but the Proactive thread then hit a
BRK and aborted with `pthread_t was corrupted`; launchd SIGKILLed SpringBoard
after ~38 min. The main thread was still looping on
`bulletinboard.settingsconnection`. Hijacking `_exit` is the wrong layer.

Run-124 skipped the lock-screen cover sheet
(`SIMUWEB_SKIP_COVERSHEET=1` swizzles
`SBCoverSheetPresentationManager loadViewsIfNeeded` and both
`SBCoverSheet…ViewController loadView`). The swizzles installed and
`loadViewsIfNeeded` was skipped, but the bulletinboard settings loop continued
and SpringBoard still exited `_exit(2)` after ~34 min from the Proactive path.
No ring.

Run-125's backtrace named the settings loop: it is a **background**
UserNotificationsUIKit init, not the main thread:

```
-[BBSettingsGateway effectiveGlobalScheduledDeliverySetting] ...
  <- -[NCBulletinNotificationSource initWithDispatcher:observer:queue:]_block_invoke
    <- libdispatch worker
```

Run-126 skipped
`-[NCBulletinNotificationSource initWithDispatcher:observer:queue:]`
(`SIMUWEB_SKIP_NC=1`); the skip installed and fired, and the background
BBSettingsGateway loop disappeared. But the main-stack auto-capture was armed
on the first `SIMUWEB-NSXPC-BT` line, which no longer occurs, so nothing was
captured. SpringBoard still exited `_exit(2)` from the Proactive path at
~36 min.

Run-127 changed the capture trigger to the first
`SIMUWEB-COVERSHEET-SKIP SBCoverSheet…` call, but the sb-snap monitor was
reading the SpringBoard log from `/Volumes/SystemRoot/work/…` (a
Darling-internal path) while it runs in the Linux VM, where the file is
`/work/…`. The trigger never matched. SpringBoard still exited `_exit(2)` from
the Proactive path at ~36 min.

Run-128 fixed the monitor path to `/work/springboard.stderr.*.log`, and the
capture fired at the coversheet call — but the main thread's `sp` was on the
`0x6be…` mach-trap stack, so it missed the app frames, which live in the fixed
high mapping `ffffcf000-fffffc000`. SpringBoard exited before that mapping
could be dumped manually.

Run-129's high-mapping capture worked and named the main-thread chain:

```
SBSystemAppMain
 -[SpringBoard applicationDidFinishLaunching:]
  -[SBSystemApertureWindowSceneDelegate scene:willConnectToSession:options:]
   -[SBSystemApertureCoordinator systemApertureWindowSceneDidConnect:]
    -[SBSystemApertureController createSystemApertureWindowWithWindowScene:]
```

The main thread is connecting the **System Aperture (Dynamic Island)** window
scene, an auxiliary window. `scripts/symbolize-appstack.py` performs this
symbolization from `nc-appstack.bin`.

Run-130 skipped that scene entirely (`SIMUWEB_SKIP_APERTURE=1` swizzled both
the aperture scene delegate and `createSystemApertureWindowWithWindowScene:`).
Both fired, but SpringBoard then SIGSEGV'd in
`-[SBApplicationShortcutService
_sanitizeApplicationShortcutItems:withEntitlements:].cold.1` (the delegate skip
left the window-scene graph inconsistent; the shim's BRK skip continued into
an invalid `objc_msgSend`, `x0=0x8000100`). SpringBoard was gone.

Run-131 narrowed it: keep the scene delegate/coordinator, skip only
`createSystemApertureWindowWithWindowScene:`. The skip fired, no shortcut
crash occurred, and SpringBoard continued through bulletinboard observer,
assistant, duet, proactive predictions, and carkit — then hit the same
ProactiveSupport `_exit(2)`.

Run-132 re-enabled `SIMUWEB_IGNORE_EXIT2=1` but parked the fatal background
thread forever with `pause()` instead of `pthread_exit`:

```
MALLOCSHIM-EXIT-IGNORED which=_exit ra=0x1e5b288c4
MALLOCSHIM-EXIT-PARK which=_exit ra=0x1e5b288c4
```

The park worked: SpringBoard survived the full 7200 s run and the Proactive
exit never killed it. But `simfb.ring` stayed 0, and the log became a repeated
`std::bad_alloc` / `terminate_handler unexpectedly threw` loop. The guest had
4 GB and dmesg showed order-8 9p allocation failures.

Run-133 tried `LIVE_MEM=6144` and failed before boot: the unkernel kernel is a
32-bit WebAssembly memory, so **4 GiB is the hard ceiling** (`more than 4 GiB
needs the wasm64 kernel`). RAM cannot be raised in this harness.

Run-134 fixed the memory problem: `vm.min_free_kbytes=65536`,
`vm.watermark_scale_factor=200` and periodic `compact_memory` removed the
`std::bad_alloc` loop completely. SpringBoard survived the full 7200 s run
(~1.37 GB RSS, 16 threads), the Proactive `_exit(2)` stayed parked, and there
was no crash. `simfb.ring` remained 0.

The decisive timeline finding: backboardd only logged `simfb: display` (and
the harness created `/work/display-ready`) at **02:32**, ~2 h after boot. But
SpringBoard had been running since the first minutes, because the installed
`com.simuweb.loadspringboard.plist` ran `/bin/launchctl load` directly every
300 s from boot. The display-waiting `loadspringboard` helper was never used.
So SpringBoard tried to create its FrontBoard scene before the simfb display
registry existed; the main thread parked in a synchronous
BoardServices/FrontBoardServices XPC (`xpc_connection_send_message_with_reply_sync`)
from UIKit. It was idle in `recvmsg` at timeout.

Run-135 (in flight) fixes the ordering:

- the loader job runs `/work/loadspringboard` with `RunAtLoad=true`;
- the helper waits up to 86400 s for `/work/display-ready` (was 600 s), does
  not load SpringBoard without it, and sleeps 30 s after the flag;
- `LIVE_DISPLAY_WAIT_SECS=12000` lets the harness wait that long for
  `simfb: display`;
- `LIVE_SECS=9000` leaves SpringBoard time after the display appears;
- sb-snap now copies backboardd logs through `nsenter` and dumps the high app
  stack every ~10 min.

Result: run-135 was killed by the harness at 8000 s, but it proved the
display ordering: with SpringBoard held back, `simfb: display` /
`/work/display-ready` appeared at **04:44**, ~3 min after launch (run-134,
with SpringBoard running from boot, took ~2 h). The display does not depend on
SpringBoard.

However, `loadspringboard.log` stayed empty and SpringBoard never started.
Run-136's guest launchd log gave the exact cause:

```
Could not find and/or execute program specified by service:
2: No such file or directory:
/Volumes/SystemRoot/runtime/Volumes/SystemRoot/work/loadspringboard
```

launchd resolves a job's `ProgramArguments[0]` **relative to the runtime
root**, so a helper under `/Volumes/SystemRoot/work` becomes
`<runtime>/Volumes/SystemRoot/work/...` and cannot exec. The old direct job
worked only because `/bin/launchctl` maps to the real runtime binary.

Run-137 removed the helper: the job is now
`/bin/launchctl load .../com.apple.SpringBoard.plist` with
`WatchPaths=[/Volumes/SystemRoot/work/display-ready]`,
`RunAtLoad=false`, and a 600 s `StartInterval` fallback. Result: WatchPaths
does **not** fire on 9p (`launching: interval`), but the interval fallback
works. `display-ready` was created at 07:32 (~3.5 min); launchctl loaded the
plist at 03:38:11 (guest clock) and SpringBoard spawned at 03:38:40 (pid
4351). SpringBoard then ran for ~10 min of the 1200 s run, showing sustained
launch XPC activity (systemstatus, commcenter, telephonyutilities,
dmd.policy) — no longer parked at the early FrontBoard scene sync. No ring;
the run was too short.

Run-138 (`LIVE_SECS=5400`, harness-killed at 7000 s) was the breakthrough:
SpringBoard spawned at guest 04:10:33 and stayed alive for ~55 min; the
Proactive exit was parked, no crash, but no ring. The main thread was no
longer in the early FrontBoard scene sync. High-stack captures:

- tick 200: `applicationDidFinishLaunching:` ->
  `SBManagedDisplayWindowSceneDelegate scene:willConnectToSession:options:` ->
  `_configureForConnectingWindowScene:windowSceneContext:` ->
  `SBHomeAffordanceInteractionManager initWithWindowScene:`
- tick 240: `applicationDidFinishLaunching:` ->
  `SBHomeScreenViewController viewWillLayoutSubviews` ->
  `_updateIconContentViewOrientationAndLayoutIfNeeded` ->
  `_performInitialLayoutWithOrientation:` ->
  `SBHomeScreenController iconManager:willUseRootFolderControllerConfiguration:`

At tick 240 the main thread was in `recvmsg` inside that layout call. Only 9
`com.apple.lsd.icons` sync calls occurred, so this is slow single-vCPU layout,
not an icon-fetch storm. The run simply ended too soon.

Run-139 (`LIVE_SECS=7200`) gave SpringBoard ~72 min but still no ring. The
periodic stacks show the main thread moved from
`_completeStartupAfterMainSceneConnect:` (tick 200) into
`SBHomeScreenController initWithWindowScene:` (ticks 240-320), specifically
inside `setIconModel:` (the return address at +1996 is right after
`bl _objc_msgSend$setIconModel:`). The callee chain is SpringBoardHome ->
CoreServicesStore / UniformTypeIdentifiers / CoreServices / CoreGraphics, and
`MALLOCSHIM-ICON-SOFT` never fired. The Home Screen is spending 30+ min
enumerating app records to build the icon model on one vCPU; this is before
icon rendering. Background UNS queues also loop on the denied
`BBSettingsGateway effectiveSectionInfoForSectionID:` self-XPC.

Run-140 (2400 s) got SpringBoard through dyld into
`applicationDidFinishLaunching:`, but the new icon-model swizzle logged
`SIMUWEB-ICON-MODEL-SKIP no method`: the setter is not on
`SBHomeScreenViewController`. The run was also too short (main thread was still
in early `SBBiomeAppearanceChangeObserver` startup at tick 80). No ring.

Offline `otool -oV` on SpringBoard found the real method:
`-[SBHomeScreenController setIconModel:]` (and
`-[SBFloatingDockSuggestionsModel setIconModel:]`). Run-141 retargeted the swizzle to `SBHomeScreenController`. It installed
exactly (`old=0x52a80abb0`) but the no-op was never called in 64 min; the main
thread had not reached `setIconModel:` yet.

Run-142 added `SIMUWEB_SKIP_BB_SECTION_INFO=1`; it installed and fired 54
times (only one bulletinboard XPC begin remained). The main thread progressed
through `SBExternalDisplayBiomeDonor` (tick 120) and `SBIconController
initWith...` (tick 160) to `SBHomeScreenController initWithWindowScene:`
(ticks 200/240), but the icon-model no-op still never fired and there was no
ring. The Home Screen path is too heavy for the emulator.

Run-143 tested the minimal-window path. The swizzle installed and fired
(`SIMUWEB-MINIMAL-SCENE window=... scene=...`), but SpringBoard immediately
threw `NSInternalInconsistencyException: Unexpected state: UI locked during
boot unexpectedly`, then the abort/BRK path fell into the `std::bad_alloc`
loop. No ring. Skipping the whole scene configure corrupts the boot/UI-lock
state machine.

Run-144 removed both `SIMUWEB_MINIMAL_SCENE` and `SIMUWEB_SKIP_COVERSHEET`.
The cover sheet loaded normally (`SBCoverSheetPrimarySlidingViewController
loadView` -> `SBLockScreenManager performDeferredInitialization`), with no
`UI locked` exception and no `bad_alloc`; the pre-display race was the
original cover-sheet blocker. SpringBoard then reached
`SBHomeScreenController initWithWindowScene:` again and ran past the 5400 s
budget. No ring.

Run-145 re-enabled the minimal scene **with** the cover sheet. The hook fired
and created the window, but the same `NSInternalInconsistencyException:
Unexpected state: UI locked during boot unexpectedly` returned, followed by
the `bad_alloc` loop. Skipping `_configureForConnectingWindowScene:` is
intrinsically incompatible with the boot state machine. Reverted.

Run-146 ran the run-144 configuration plus periodic `/work/unwind` captures.
At tick 80 the main thread's app stack was reachable and showed
`skip-orb-prewarm +0x874 (repl_appdidfinish)` -> SpringBoard
applicationDidFinishLaunching -> SpringBoardFoundation/libdispatch; i.e. it was
still in early startup. At ticks 160/240 the thread was in a syscall with
fp/sp on the mldr stack (`0x6be...`), so the unwinder could not cross into the
app stack. The flat scan remains the only late-stage evidence:
`SBHomeScreenController initWithWindowScene:` +1996 (the `setIconModel:` call
site). No ring.

Run-147 (in flight) swizzles **both** `setIconModel:` implementers
(`SBHomeScreenController` and `SBFloatingDockSuggestionsModel`) under
`SIMUWEB_SKIP_ICON_MODEL`. If the call fires, the Home Screen init should get
past the icon-model setup; if neither fires, the init is blocked before the
call and the next step is workload reduction (fewer installed apps), not more
method swizzles.

If the scene sync returns, expect the first CA transaction/`simfb.ring`.
If SpringBoard still parks in the same FrontBoard XPC, the next step is to
trace the BSService message body (service/domain) or delay SpringBoard further
until backboardd's FrontBoard services are fully initialized.

## Latest (2026-12-10 19:25) — prewarm cleared; self-XPC deadlock at bulletinboard

Run-113 (prewarm skip, 7200 s) proved the shim works:

```
SIMUWEB-ORB-PREWARM installed class=SiriPresentationViewController old=0x5c90034b4
SIMUWEB-ORB-PREWARM skipped class=SiriPresentationSpringBoardMainScreenViewController
```

SpringBoard then progressed past the old park and through carkit into
`bulletinboard.settingsconnection` / `coreduetd.context` sync calls — further
than run-112 reached. It then wedged: the settings-proxy count was static at
61 over 20 s and the main thread stayed in `recvmsg(0xfff)`.

The SpringBoard LaunchDaemon itself registers these MachServices:

```
com.apple.bulletinboard.settingsconnection
com.apple.bulletinboard.dataproviderconnection
com.apple.bulletinboard.observerconnection
com.apple.bulletinboard.serverconduitconnection
```

So SpringBoard is making a synchronous NSXPC call back into its **own**
listener; if the handler needs the same thread this deadlocks. Run-114 adds a
new env-gated mallocshim feature:

- `SIMUWEB_XPC_FAILFAST_SELF`: comma-separated service names whose sync/async
  sends return `XPC_ERROR_CONNECTION_INVALID` immediately (the async path also
  invokes the reply block). It is checked in both `shim_xpc_send_sync` and
  `shim_xpc_send_reply`.
- `SIMUWEB_XPC_TRACE_SYNC` + `SIMUWEB_XPC_TRACE_MATCH`: log sync/async sends
  whose service name contains the match string, without flooding stderr.

Run-114 used `SIMUWEB_XPC_FAILFAST_SELF=...settingsconnection` +
`SIMUWEB_XPC_TRACE_SYNC=1` + `SIMUWEB_XPC_TRACE_MATCH=bulletinboard`. The
fail-fast fired six times as designed, but the run still had no ring; the
trace showed an async send to `bulletinboard.observerconnection` that was
**not** denied, and the final main thread was in `recvmsg(0xfff)` again.

Run-115 tried the four-service denylist plus a main-thread trace, but
`dlsym(RTLD_DEFAULT, "pthread_main_np")` in the XPC send path crashes
launchd_sim during early startup (SIGSEGV, `LAUNCHD_RC=139`; dserver fault in
`libsystem_kernel`). That trace was diagnostic only and has been reverted.

Run-116 had the four-service denylist in SpringBoard's environment (confirmed
via `/proc/3264/environ`) and the shim md5 matched, but produced **zero**
`TRACE-SYNC` and zero `FAILFAST-SELF` lines. The trace itself requires a
successful `xpc_name_for()`, so the 64-entry connection-name table was full
(46 NSXPC mach inits alone, plus anonymous connections). Fix: `XPC_MAX_CONNS`
raised to 1024, plus a one-shot `SIMUWEB-XPC-NAMES-FULL` log if it ever fills.
Run-117 confirmed the table fix: `TRACE-SYNC`/`FAILFAST-SELF` fired many times
for `bulletinboard.settingsconnection`, so the deny is active. It still did
not frame; the main thread remained in `recvmsg(0xfff)` and the settings loop
continued, so the blocking send is on a connection the registry did not name.

Run-118 (in flight) adds two **weak imports** (no `dlsym` in the send path):
`xpc_connection_get_name` as a fallback for registry misses, and
`pthread_main_np` for a capped main-thread send trace
(`SIMUWEB_XPC_TRACE_MAIN=1`). If it parks, the last main-thread
`TRACE-SYNC/ASYNC` line names the blocking service even when the registry
missed it. Early boot was verified clean. If it frames, next is the CA
transaction/present.

## Latest (2026-12-10 17:55) — the park is Siri orb prewarm; exp 113 skips it

Run-112 (full stack, 7200 s, zone + sandbox fixes, staged GPUCompiler,
async XPC fail-fast, NSXPC logger, no framework stubs) parked SpringBoard's
main thread in a futex. The unwind is exact:

```
-[SpringBoard applicationDidFinishLaunching:] +5164
  -[SBAssistantController init] +172
    -[SiriPresentationSpringBoardMainScreenViewController init] +88
      -[SiriPresentationViewController(SUIC) prewarmOrbViewShaders] +72
        SUICOrbView initWithFrame: -> SiriUICore -> Metal -> libdispatch -> futex
```

The "12 QuartzCore shaders" from run-108 were the Siri orb library; the main
thread is synchronously waiting for Metal to build the orb's render
pipelines.

launchd shows the failure mode: the per-client service
`com.apple.MTLCompilerService.F055F424-...` was requested at 13:35:13,
`xpcproxy_sim` spawned at 13:35:14, but the service only reached `running` at
13:36:08 and finished uncorking at 13:36:29 (~76 s). The working mini run
(run-109) is identical except it reaches `running` in ~16 s. In the full run
the client's compile request is lost before the service is ready; the
service is idle (13 s CPU total, no `SANDBOX-OK`), and the client waits
forever.

Negative: SIGKILLing the orphaned service clears the Metal futex but parks
the main thread in `recvmsg(0xfff)` in the XPC error path; it does not
recover, and no new instance is spawned.

Exp 113 therefore no-ops only
`-[SiriPresentationViewController(SUIC) prewarmOrbViewShaders]`
(`port/syncxpc/skip-orb-prewarm.m`). It hooks
`-[SpringBoard applicationDidFinishLaunching:]`, dlopens
SiriUIActivation at the normal point, and swizzles the one method; gated by
`SIMUWEB_SKIP_ORB_PREWARM=1` in the bootstrap child env. The real orb still
compiles lazily when Siri is presented. `displaylink-loader` loads it in the
SpringBoard branch. Run-113 is the full stack with this shim, 7200 s.

Next: if run-113 still has no ring, unwind the new main-thread park the same
way (sb-snap + `code-*.bin`/capstone windows + launchd log). If the prewarm
returns and launch proceeds, the next gate is the first CA transaction /
backboardd present. Root-cause fix for the compiler-service race remains
open: either pre-warm/pre-stage the per-client service or make
`_MultipleInstances` false with a boot-time instance.

## Latest (2026-12-10 12:40) — MTLCompilerService root-caused and fixed

The "every compiler-service instance SIGSEGVs after ~14 s" blocker is a
**mallocshim bug**, not LLVM, Metal, or the host backend:

- `isProbGuardMallocEnabled` in the service walks
  `malloc_zones[0..malloc_num_zones)` and calls `malloc_get_zone_name()`, then
  `strncmp(name, "ProbGuardMallocZone", 20)` with no NULL check.
- The shim published a **1-entry** `malloc_zones` array but left the cache's
  `malloc_num_zones` (`0x22e16c158`) at its real value (>= 2). The walk read
  past the array and passed a NULL zone name; the service died in
  `libsystem_platform/strncmp` with `fault=0x0` before accepting any request
  (hence the client's "Failed to check-in" invalidation reason).
- Fix in `port/mallocshim/mallocshim.c`:
  - publish a 64-entry zones array filled with the named shim zone, sized from
    the cache count, and write the count back;
  - interpose `malloc_get_zone_name` to return `"SimuWebUnnamedZone"` for a
    NULL/foreign zone or name.

Evidence: `experiments/2026-12-07-cm-crash/run-93.log` (crash:
`pc=libsystem_platform strncmp, lr=MTLCompilerService+0xcf4, fault=0x0`) and
`run-94.log` (service alive, full compiler stack mapped, no fault records,
compiling at 21.7% CPU when the 420 s budget expired). Fixture with the new
shim: `LIVE_NODE_PASS` (900/900). `run-96` (900 s) waits for the first compile
reply. Fast reproducer: `port/mtl-probe/` (`MtlProbe.app`, `run-93.sh` style
mini stack) — no SpringBoard boot needed.

### Update (2026-12-10 13:50) — second compiler stall: sandbox extension consume

With the zone fix the service gets to its request handler and then parks
before `_compileRequestMain`. `MTLSandboxExtensionContainer::setSandbox` calls
`sandbox_extension_consume` for the client's tokens
(`x86sim-sandbox-extension;...`), and under Darling that call never returns.
`port/mallocshim/sandbox-ok.m` (loaded via the bootstrap) interposes
`sandbox_extension_consume`/`release`/`sandbox_init` with success; the service
then initialises libdispatch and actually compiles (live `sb-snap/compiler.log`
shows a runnable worker, RSS 149→155 MB, full LLVM stack mapped).

The remaining cost is the first lazy compile: it reads the 126 MB
`GPUCompiler.framework/.../Libraries/lib` tree (including
`monolithic_metal.pcm`) over 9p, and the worker is repeatedly found in
`state=D` on `openat`/`newfstatat`. `LIVE_STAGE_GPUCOMPILER=1` in
`scripts/run-live-node.mjs` now copies that tree to tmpfs and bind-mounts it
before launchd_sim starts; `run-106` (900 s) tests whether the first compile
then completes and `newLibraryWithSource:` returns a real `MTLLibrary`.

### Update (2026-12-10 16:45) — compiler works; the park moved back to sync XPC

- `run-106`/`run-109` (mini probe): with `sandbox-ok` the compiler service
  receives the request, initializes libdispatch, and runs a compiler worker
  (RSS 287 MB); the first MSL-source compile is just very slow (the
  `monolithic_metal.pcm` stdlib) and outlives the 900 s budget.
- `run-108` (full stack, 7200 s, staged GPUCompiler): SpringBoard loads all 12
  QuartzCore shaders (`SIMUWEB-MTL function * -> ok`), creates the compiler
  service (spawned, `running`), but the service's stderr shows no
  `SANDBOX-OK`: the compile request is never sent. SpringBoard's main thread
  is parked in the dserver RPC socket (`recvmsg 0xfff`) after the last
  fail-fasts (`assistant.settings`, `coreduetd.context`); `simfb.ring` stays 0.
- So the compiler service is no longer the blocker for the frame. The
  remaining gate is the known sync-XPC park class, now on an async
  send/reply + semaphore path that the current fail-fast does not cover.
  Next: extend `SIMUWEB_XPC_FAILFAST` to
  `xpc_connection_send_message_with_reply` (invoke the reply handler with
  `XPC_ERROR_CONNECTION_INVALID` when the recorded service is absent) and log
  the service name; if NSXPC uses a private call, patch its call site.



Update (15:26): run-65 (honest seeded-store full stack) has SpringBoard
alive, past dyld, and issuing real LS queries. `com.apple.springboard` proxy
resolves with `bundleURL=.../SpringBoard.app/`, `applicationType=Hidden`;
MobileSafari and Preferences resolve as `System`. No `_systemAppInfo`
exception. `mobiletimer` is nil because that app has no Info.plist in this
runtime (most `Applications/*.app` do not), so this is expected and not a
store gap. Still waiting on `applicationDidFinishLaunching`, first CA commit,
`simfb: frame`.

Update (15:32): run-65 crashed after the LS probes, but the fault was in
the shim: `_shim_malloc_size` read `[ptr-16]` for a pointer CoreFoundation
passed from `_CFBinaryPlistCreateObjectFiltered` (x0=0xba0de8e86d948e7e,
not a heap block). Fixed by guarding malloc_size/realloc with a bump-region
registry (`in_heap`). Fixture regression in flight; then experiment 66
re-runs the honest seeded-store full stack with only this shim change.

Update (16:17): run-66 (guarded malloc_size) reached the same point
(springboard/mobilesafari/Preferences/mobiletimer probes, all with real
data) and then died of SIGSEGV with no shim dump — the crashing thread had
no dserver RPC socket for fd-2. The shim's crash page is at
/dev/shm/cm-crash.<pid>.bin, which is per-process here and dies with the
process; moving it to /work/sb-snap did not create files (early-constructor
file creation does not work). An altstack attempt (SA_ONSTACK/sigaltstack)
broke guest bootstrap and was reverted.

Fast reproducer in flight: `lsprobe2` (mini tree) resolves the same proxies
and calls `-infoDictionary`, `-appInfo`, `CFBundleCreate`,
`CFBundleGetInfoDictionary` on each — the suspected post-probe contract.

Update (16:52): two mini-tree results reframe the SpringBoard crash.

- Crash visibility fixed: `crash_handler` now calls
  `shim_host_socket_checkin()` first, giving the faulting thread its dserver
  RPC socket. `crashtest` (deliberate fault on a libdispatch worker) produced
  a full MALLOCSHIM-CRASH dump (`sig=0xb pc=0x1000006c0 fault=0x40`).
- `lsprobe2` proves the post-probe CF path is clean: for springboard,
  mobilesafari and Preferences it resolves the proxy, `bundleURL`,
  `CFBundleCreate` (type 31), `CFBundleGetInfoDictionary` (type 18) and
  `CFBundleGetIdentifier` (type 7). `infoDictionary`/`appInfo` selectors are
  absent on `LSApplicationProxy` (Darling gap), not the fault.
- Therefore SpringBoard's SIGSEGV is after the four proxy probes and after
  the `container_system_group_path_for_identifier` success
  (systemgroup.com.apple.configurationprofiles). Run-72 (in flight) is the
  full stack with the checkin shim; its crash dump should now report the
  actual pc/lr.

Update (17:26): run-72 died after the configurationprofiles container
lookup with **no** crash dump despite the working checkin shim. The kernel
console shows the signature of **main-thread stack exhaustion**:
`GUP no longer grows the stack ... fff7fc000-fffffc000 (fff7fb000)` at the
crash instant, and launchd_sim's rlimit is `Max stack size 8388608` (8 MB).
A stack-overflow SIGSEGV cannot push a signal frame, so no handler runs —
this explains the silent deaths.

Experiment 73 (in flight): SpringBoard's launchd job now sets
`SoftResourceLimits`/`HardResourceLimits` `Stack` = 67108864. If the
recursion is finite it should pass; if unbounded, the same GUP warning
returns at the 64 MB boundary. `/proc/<pid>/limits` is captured to confirm.

Update (18:05): the 8 MB stack exhaustion is fixed by `ulimit -s 65536` in
the boot shell before `launchd_sim` (SpringBoard inherits 64 MB; launchd
plist rlimits are ignored). Run-74 then passed the LS probes and the first
system-group lookup, but the main thread hung in a second, synchronous
`container_query` legacy lookup: container_system_group_path_for_identifier
-> _container_legacy_lookup -> xpc_connection_send_message_with_reply_sync.
Both containermanagerd processes are alive and idle; no reply arrives.

Experiment 75 (in flight): env-gated `SIMUWEB_CSG_LOCAL=1` in the shim's
CSGF interposer resolves `systemgroup.*` identifiers locally to the real
`<device>/data/Containers/Shared/SystemGroup/<id>` directory when it exists;
all other calls still go to containermanagerd.

Update (18:48): run-75's 64 MB stack was also exhausted (`ffbffc000-fffffc000`,
64 MB region). Recursion cycle from the 18:33 dump: STStatusDomainPublisher
XPC setup fails (no `com.apple.systemstatus.publisher`) -> NSXPCConnection
error block -> `_resendDataIfNecessary` -> setup again -> ... unbounded.
The daemon exists: `SystemStatusServer.framework/Support/systemstatusd`, job
`com.apple.systemstatusd-nonui.plist` declares all three mach services.
Experiment 76 loads that job into the user domain (root-cause fix).

Update (20:18): systemstatusd fixed the status-domain recursion. Run-78
then survived to the LS probes + container lookup but its main thread parked
for minutes in Linux `recvmsg` (syscall 212, x0=4095, the dserver RPC socket)
waiting for a guest syscall reply that never came; 8 minutes later a
watchdog-style assertion fired and our own assert logger crashed on a `-1`
argument (`_write_str`, x0=-1). cfprefsd and all other daemons were healthy;
the last app message was an NSUserDefaults/CFPreferences warning.

Diagnostics now in the shim: pointer-validated assert logging; the sampler
thread doubles as a stuck detector (90 s unchanged pc -> logs the guest
fp-chain, `MALLOCSHIM-STUCK`). The sampler previously failed to start because
`getenv` is not usable in the constructor; it now starts in `__libkernel_init`
after `build_environ`. Run-80 (in flight) exercises it.

Update (20:59): CFPreferences (prefprobe) and repeated CSGF container
lookups (csgprobe) both complete cleanly in the mini tree, so neither is
SpringBoard's parked RPC. Important fix: `SIMUWEB_CSG_LOCAL` was never set -
the bootstrap env is flat fields under `Bootstrap.Child`, not an
EnvironmentVariables dict; it is now set correctly. SpringBoard's loader
branch now also loads `syncxpc.dylib` (passive logger of every synchronous
XPC send with connection/message description) and `syncxpc-hook4.dylib`.
Experiment 83 (in flight) should name the connection whose reply never
arrives.

Update (22:26): the remaining blocker is a recurring pattern, not one
service: every missing daemon that SpringBoard looks up **non-optionally**
(no 0x200 flag) leaves its synchronous XPC without a reply, parking the main
thread (pc=recvmsg x0=4095, utime frozen) until a watchdog asserts ~8 min
later. Loaded and verified so far: systemstatusd, profiled (both spawned and
registered). After profiled, SpringBoard advanced and parked on the next real
lookup, linkd.registry. Experiment 86 batch-loads the existing missing
daemons (linkd, accountsd, fontservicesd, biomed, biomesyncd, tccd,
appprotectiond, carkitd, ManagedSettingsAgent) via loaduser. Note the
sync-XPC interposer does not work when late-dlopened (dyld does not rebind
interpose tables), so loader hooks must patch call sites directly.

Update (23:06) — major milestone: SpringBoard now reaches Metal.
The daemon batch fixed the parked-XPC deaths; the next (and now only)
blocker is the render pipeline. With the guarded assert logger the text is:
`Render Pipeline Descriptor Validation / vertexFunction must not be nil.`
(`func` empty, `file=validateWithDevice`). The main thread was creating a
Metal render pipeline, not waiting on a daemon. The runtime ships 137
metallibs including QuartzCore.framework/default.metallib (CoreAnimation
shaders); SpringBoard.app has none, so the nil function comes from
metal2vulkan failing to provide a QuartzCore shader. Experiment 87 runs with
LIVE_MTLVK_LOG=1 to capture the failing library/function.

## Latest (2026-12-09 15:05) — LaunchServices client store populated (SOLVED)

- Ran the full, unpatched LS rebuild once in the mini tree (exp 63). It
  completed in ~38 min: `scan-begin` 406, `_seedingInFlightCount` 2 → 0.
- Exported the completed tmpfs database; archived at
  `/tmp/lsdb-seeded-2026-12-09` (installer `/tmp/install-ls-seeded.sh`).
- Exp 64: seeded store + **no LS patches** in the mini probe gives
  `allApplications count=163`, `com.apple.springboard` bundleURL
  `file:///.../SpringBoard.app/` type `Hidden`, MobileSafari/Preferences
  `System`, `scan=0`. The client store is genuinely populated.
- Conclusion: the served working store is created by the seeding pass; a
  store written by that pass persists the seeded state and is served
  correctly. No client-side bypass needed.
- Exp 65 (in flight): full stack, seeded store installed in full.5, tmpfs LS,
  `SIMUWEB_LS_SKIP_SEED` removed from bootstrap (honest path), SpringBoard
  normal 300 s delay, `LIVE_SECS=3600`. Success criteria: no `_systemAppInfo`
  exception, `SBApplicationController` init completes, first CA commit,
  `simfb: frame`.

## Latest (2026-12-09 14:15) — skipping seeding serves an empty working store

- With skip-seed, `_LSServer_CopyLocalDatabase` returns a real DB object, but
  the client store is empty (`allApplications count=0`, all bundleURL nil).
  The snapshot function `_LSDatabaseCreateSnapshotAgainstAccessContext` is not
  called on this path.
- Both persistent stores tried (SimuWeb UIKit Reference and BF6AD24E, both
  build 24B8117 with com.apple.springboard) give the same empty client store.
- Interpretation: `_LSDatabaseCreateFromPersistentStore` opens the disk store,
  but the server serves a **working** store that the seeding pass populates.
  Skipping seeding leaves it empty; the seeding pass must run at least once.
- Experiment 63 (in flight): long mini-tree rebuild (no SpringBoard, 4 h),
  with `sb-snap` exporting the tmpfs database to `/work/lsdb-seeded` when
  `_seedingInFlightCount` returns to 0. That seeded store will be installed on
  disk and reused for the full stack.

## Latest (2026-12-09 12:47) — the client LaunchServices store is empty

- SpringBoard's proxy lookup now succeeds and returns an LSApplicationProxy,
  but every proxy (com.apple.springboard, com.apple.mobilesafari,
  com.apple.Preferences, com.apple.mobiletimer) has `bundleURL = nil` and
  `applicationType = nil`. Only `bundleIdentifier` is populated.
- So the client-side LS database (received from lsd) is empty; the nil
  `_systemAppInfo` is a symptom, not a missing SpringBoard record.
- A fast reproducer, `port/ls-container/lsprobe.m`, is installed as
  `com.simuweb.lsprobe` in `/tmp/opencode/simuweb-cmmin.1`; it performs the
  same proxy lookups against the mini-tree lsd in ~5 minutes.
- Next: use the mini tree to compare server-store variants
  (`/tmp/install-ls-systemdataonly.sh` serves the SystemDataOnly CSStore over
  the System- file) and instrument lsd's server-store snapshot
  (`_LSServer_CopyLocalDatabase`, `_LSDatabaseCreateSnapshot`) to see whether
  the server sends real records.

## Latest (2026-12-09 00:48) — SpringBoard reaches SBApplicationController

Run-51 (skip-seed + genuine DB + malloc_zone_memalign replacement) got
SpringBoard past both previous gates:

- no LaunchServices rebuild (`scan-begin = 0`), the server-store request is
  served;
- no malloc crash after `applicationDidFinishLaunching` (the
  `malloc_zone_memalign` replacement holds; fixture still 900/900 PASS).

New gate:

```
simshim: exception name: NSInternalInconsistencyException
simshim: exception reason: Got nil for _systemAppInfo.
  -[SBApplicationController initWithTelephonyStateProvider:]+0x550
  -[SpringBoard applicationDidFinishLaunching:]+0x68
```

The served CSStore contains `com.apple.springboard` (395 hits) in both the
main and SystemDataOnly stores, so the next question is which LS query returns
nil and whether SpringBoard rejects the served store (domain/session or the
unset seeded header flag). Suggested next runs are listed in
`experiments/2026-12-07-cm-crash/README.md` (serve SystemDataOnly, instrument
the SpringBoard LS query, instrument client-side `isSeeded`).

## Latest (2026-12-09 00:27) — malloc_zone_memalign replaced in the shim

- Publishing the extended malloc_zone_t fields was not sufficient:
  `malloc_zone_memalign` (0x1c00e9610) dispatches through `[zone+0x70]`, and
  SpringBoard's zone instance still had a null slot (pc=0 after
  applicationDidFinishLaunching).
- `port/mallocshim/mallocshim.c` now far-branches the entry of
  `malloc_zone_memalign` to `shim_malloc_zone_memalign` (aligned bump
  allocation), so no caller can dispatch through a null zone method.
- Fixture re-validated with that shim: `frames=900 distinct=900 ring_seq=900
  LIVE_NODE_PASS`.
- `run-51` (full stack, skip-seed + genuine DB + this shim) is in flight.

## Latest (2026-12-09 00:03) — SpringBoard past LaunchServices; malloc zone fixed

- `ls-skip-seed` now also patches the client path:
  `__LSServer_GetServerStoreForConnectionWithCompletionHandler` checks
  `-[_LSDatabase isSeeded]` (+0x94); forcing that branch to "serve" stops
  SpringBoard's request from starting a rebuild. Mini and full runs show
  `SIMUWEB-LS-SKIP-SEED installed=2`, `scan-begin = 0`.
- SpringBoard in run-49 reached `applicationDidFinishLaunching` and then
  crashed at `malloc_zone_memalign+0x110` with pc=0: the mallocshim's
  `malloc_zone_t` had no `memalign` slot. Fixed in
  `port/mallocshim/mallocshim.c` (extended zone: version 4, memalign,
  free_definite_size, pressure_relief). Fixture re-validated:
  `frames=900 distinct=900 30 FPS ring_seq=900 LIVE_NODE_PASS`.
- `run-50` (full stack, skip-seed + fixed shim + genuine 8.6 MB DB) is in
  flight to see the next gate after applicationDidFinishLaunching.

## Latest (2026-12-08 23:15) — LaunchServices rebuild skipped with a genuine DB

- Root cause of the every-boot rebuild: `-[LSDatabaseBuilder
  createAndSeedLocalDatabase:]` opens the persistent store, then rebuilds
  unless **both** `-[_LSDatabase isSeeded]` and `-[_LSDatabase
  isSeedingComplete]` are true. In this emulation they are false even for a
  complete 8.6 MB CSStore produced by the same iOS 27.2 runtime on a real
  CoreSimulator device (a recovery/session flag, not the file contents).
- The store opens successfully (`_CSStore initWithContentsOfURL:` returns a
  valid store); the rebuild is the seeding decision, not an open failure.
- `port/syncxpc/ls-skip-seed.c` (`SIMUWEB_LS_SKIP_SEED=1`) NOPs the two
  branches at `createAndSeedLocalDatabase:+0x84/+0x90`, so the method follows
  its own "already seeded" path (install server database, commit, no seed).
  The database is the genuine reference CSStore; nothing is fabricated.
- Verified in the mini tree (run-47): no scan, `_seedingInFlightCount` stays 0,
  no SIGSEGV, lsd stays up. A swizzle-based variant that re-implemented the
  path crashed in `malloc_zone_memalign`; the NOP keeps Apple's setup intact.
- Full stack with the same patch is `run-44` (SpringBoard normal 300 s delay,
  LIVE_LS_TMPFS=1). Watch: `sb-snap/seed-flag`, absence of `SIMUWEB-ICL-T
  scan-begin`, SpringBoard leaving `__LSCopyServerStore`, `_systemAppInfo`,
  and `simfb: frame` in `sb-snap/backboardd.log`.

## Latest (2026-12-08 17:40) — the "stall" was slow CSStore I/O, now on tmpfs

- Experiment 24 proved the sync recreate XPC works: over 27 minutes lsd sent
  **99** `container_recreate_structure` requests and the user container manager
  answered **99/99** (`SIMUWEB-MCMRECV` init/preflight/exec-begin/exec-end,
  ~0.2 s each). Domain 2 is the *user* CM; domain 1 is the system CM (the old
  note had it inverted). The post-rebuild wait was not a lost reply.
- The cost was lsd's LaunchServices rebuild: ~3.7 bundles/min with
  `data/var/db/lsd` on 9p. Experiment 25 moved that directory to a seeded
  tmpfs (`LIVE_LS_TMPFS=1` in `scripts/run-live-node.mjs`; loader waits for
  `/work/ls-tmpfs-ready` when `SIMUWEB_LS_TMPFS=1`). Rate rose to **~10–24
  bundles/min**, `scanExecutableBundle` median ~1.2 s (was ~10 s).
- Active: `run-26.sh` (full stack, tmpfs LS DB, 3600 s) to see whether the
  scan completes, `_seedingInFlightCount` clears, and SpringBoard leaves
  `__LSCopyServerStore`.
- Inspect: `sb-snap/seed-flag`, `lsd.stderr.*.log` (`SIMUWEB-LS-TMPFS wait`,
  `SIMUWEB-ICL-T ... scan-end`), `containermanagerd.stderr.*.log`
  (`MCMRECV`), `backboardd.log` (`simfb: frame`).
- The genuine Dec-7 store is still not accepted (`_LSDatabaseNeedsUpdate`
  stays true), so each boot rebuilds; with tmpfs that is now minutes.
_

## Definition of done

Get a **real iOS 27.2 SpringBoard** under the unkernel runtime to emit a live
`simfb: frame <n> 1206x2622 (display 1)` whose SFBR ring sequence advances, with
actual SpringBoard UI in the decoded frame. No mock/blank/backboardd-only
frames. The verified fixture must keep passing:

```
SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0
ring seq = 900
```

Hard rules: never overwrite `mallocshim.dylib`/dserver while a VM is live (9p
mmap, SIGBUS); use the complete repo payload, not the pruned `$W7` alone;
`LIVE_CPUS=1` is the only stable full-stack mode.

## Verified current state (2026-12-08 ~01:00)

### Phase 1 — user containermanagerd FIXED

Root cause, established with real fault records (no bypass):

1. The user daemon opens `~/Library/MobileContainerManager/references.sqlite3`
   at startup (`+[MCMSQLiteDB openDBWithURL:queue:error:]`).
2. That directory is on the 9p work export (`device-a64/data`). SQLite's mmap
   I/O does not work there: `sqlite3_open_v2` returns extended error `0x150a`
   = `SQLITE_IOERR_MMAP`.
3. MCM's error block then sends `-path` to its captured `NSURL`; the receiver
   is no longer a valid object (ASCII SQLite data), and `objc_msgSend+0x8`
   SIGSEGVs. This is deterministic and happens on every relaunch.
4. Fix: mount tmpfs over `device-a64/data/Library/MobileContainerManager`
   inside launchd_sim's mount namespace, seeded from the on-disk copy. SQLite
   then opens the DB normally, the error path never runs, and the daemon is
   stable.

Evidence:

```
experiments/2026-12-07-cm-crash/run-03.log   # dserver fault trace
  signal 11 pc=0x1c0093808 objc_msgSend+0x8
  lr=0x2126f4a44 ___41+[MCMSQLiteDB openDBWithURL:queue:error:]_block_invoke+0x44
  fault=0x2c3031203d207272 (ASCII "rr = 10,"), extended errcode 0x150a
run-04-evidence/                             # thread-safe allocator: still crashes -> refuted
run-05-evidence/                             # DB on tmpfs: daemon alive 3m41s+, no SIGSEGV, no BRK-SKIP
run-06.log                                   # full stack, 1500 s
```

Full-stack result (`run-06.log`, `LIVE_MTLVK_SERVER=1`, display up):

- user `containermanagerd` **0 SIGSEGV exits** (was 6+ per run);
- lsd's real container request was answered by that daemon:

```
MALLOCSHIM-CSGF ok id=systemgroup.com.apple.lsd
  path=/Volumes/SystemRoot/work/device-a64/data/Containers/Shared/SystemGroup/4B67105D-8DCF-42D2-B9ED-85CB74A69352
```

- `simfb: display 1 1206x2622`, `frames=0` (no commit yet);
- no `Got nil for _systemAppInfo` exception (SpringBoard had not reached
  `SBApplicationController`; this is not proof of a valid store).

### Phase 2 — lsd completes a rebuild; SpringBoard reaches app launch

`run-07.sh` (mini CM+lsd stack) with **both** LS workarounds off:

- lsd asked containermanagerd for the icons system group
  (`MALLOCSHIM-CSGF ok id=systemgroup.com.apple.lsd.iconscache …`);
- lsd wrote **new** LaunchServices stores
  (`System-com.apple.LaunchServices-35651614-v2(bae2d1ce~).csstore` and
  `SystemDataOnly-…(91f5563c~).csstore`, mtime 01:03);
- `0x22e453058` (`CoreServices __ZL21_seedingInFlightCount`, the real
  `__LSDatabaseWaitForSeeding` input) read 0;
- 0 SIGSEGV, both daemons alive 4+ min.

Caveat, established by experiment 14: the mini stack has no installd, so its
rebuild lacks system application content. It proves the seeding mechanism, not
a complete LaunchServices store.

`run-10`/`run-11` then reproduced it in the full stack **and** removed the next
crash (see below): SpringBoard's main thread reached
`-[SpringBoard applicationDidFinishLaunching:]` (authoritative: the all-thread
dump) and parked in the LaunchServices store path. It had **not yet reached**
`-[SBApplicationController initWithTelephonyStateProvider:]`, so a non-nil
`_systemAppInfo` is *not* proven by those runs; the nil-exception was simply
not reached. The seeded-container-URL and DB-wait patches remain opt-in only.

### Phase 3 — BaseBoard metadata crash was allocator overlap (fixed)

The run-09 SpringBoard crash (`objc_release_x0+0x10` with an ASCII isa from
`+[BSObjCProtocol _gatherPropertyMetadataForProtocol:required:]`) was the
unsynchronized bump allocator: `stringprobe` proved
`+[NSString(BaseBoard) bs_stringWithUTF8String:]` is correct and that a copied
short string keeps its characters inline at `object+0x10`; the crash released
another live string's inline storage. Replacing the global bump pointer with
the CAS/region allocator (experiment 10) gave **0 SIGSEGV for SpringBoard, the
user CM and the system CM**, and SpringBoard's main thread reached
`applicationDidFinishLaunching` (all-thread dump; experiment 10).
The fixture still passes with that allocator (`frames=900 distinct=900 30 FPS
ring_seq=900`). Experiment 11 repeats the full boot for reproducibility and
captures the post-launch wait stack.

### Phase 4 — current blocker: no first CA commit

After app launch SpringBoard's main thread parks on `gSessionLock`
(`CoreServices __DATA 0x22e452f70`), with `frames=0`. The experiment-11
all-thread dump (`run-11-evidence/sb-now.unwind`, `lsd-seed.unwind`) gives the
exact chain:

```
SpringBoard main (tid 3408):
  -[SpringBoard applicationDidFinishLaunching:]
  → -[FBSApplicationLibrary _load] → -[LSApplicationWorkspace addObserver:]
  → LaunchServices::DMFSupport::reloadAllPolicies
  → LaunchServices::Database::Context::_get
  → _LSContextInitCommon+0x100  → os_unfair_lock_lock(&gSessionLock)   [waits]

SpringBoard worker (tid 5827) [holds gSessionLock]:
  -[FBApplicationDataStoreRepositoryManager clearExpiredUninstalled…]
  → [NSEnumerator allObjects] → _LSDBEnumerator/__LSDBEnumeratorGetNextObject
  → _LSContextInitCommon+0x280 → __LSCopyServerStore+0x3b8
  → ___LAUNCH_SERVICES_IS_RESEEDING_ITS_DATABASE_AND_MAY_BLOCK__
  → NSXPCConnection sendSelector → _xpc_connection_send_message_with_reply_sync
  → __dispatch_mach_send_and_wait_for_reply                        [waits on lsd]

lsd (tid 4005) [server-store handler]:
  -[LSDatabaseBlockingFetchClient getServerStoreBlockingWithCompletionHandler:]
  → __LSDatabaseWaitForSeeding+0x44 → dispatch_async_and_wait       [waits]
  (_seedingInFlightCount = 2)

lsd (tid 3996) [seed rebuild]:
  _LSServer_LSEnumerateAndRegisterAllBundles
  → MILaunchServicesDatabaseGatherer performGatherWithError:
  → dataContainersCreatingIfNeeded: → MIMCMContainer _containerForIdentifier:
  → container_xpc_send_sync_message                                 [waits on CM]
```

So lsd's seeding is blocked on a synchronous XPC to containermanagerd for
plugin/app-extension data containers, and the CM does not reply while creating
containers on the 9p Containers tree. Experiments 12–18 refined this:

- **12** (Containers also on tmpfs): still stuck; the wait moved to
  `-[ICLWorkspace enumerateBuiltInSystemContentWithBlock:]`.
- **13** (do not boot `mobile.installd`/`installcoordinationd`): the rebuild
  completes and the seed count clears, but experiment 14 shows the resulting
  database lacks system application info (`Got nil for _systemAppInfo`). So
  installd must stay.
- **15/16/17**: identified the client-side RPC. `container_xpc_send_sync_message`
  (entry `0x212795ad0`) takes `(domain /*1=user,2=system*/, legacy, message,
  flag, 0, 0, &error)`; the message is an xpc dictionary with
  `ContainerClass`, `Command`, `IdentifiersArray`, `PersonaUniqueString`.
  Observed at lsd startup: class 12 (system group) + `com.apple.lsd`
  (Command 39), class 10 + primary persona, and Command 20 (invalidate code
  signing cache).
- **18**: at the stall, lsd's seed thread is in
  `_xpc_connection_send_message_with_reply_sync` to
  **`com.apple.mobile.installd`** (ICL creates it in
  `+[ICLWorkspace _connectionToInstallationDaemonWithError:]`), and lsd's seed
  count sticks at 1.
- **19**: instruments installd itself. At the stall installd is *serving* the
  request — its handler thread is inside
  `MIGlobalConfiguration coreServicesAppBundleIDToInfoMap` →
  `_bundleIDMapForBundlesInDirectory:withExtension:` →
  `CFBundleRefreshInfoDictionaryAlreadyLocked` → `getdirentries64/openat`,
  loading every Info.plist in the runtime's `System/Library/CoreServices`.
  Both containermanagerd run loops are idle.
- **20**: a 60-minute run showed the scan still stuck; a fresh dump found the
  seed thread in `+[MIInstallationIdentity
  installationIdentityForBundle:settingIfNotSet:error:]` →
  `__GenerateBuiltInAppInstallSessionID` → `CoreTelephonyClientMux
  _connect_sync` → `_ensureConnectionSetup_sync:` → `dispatch_lane_barrier_sync`.
  Static analysis: `_CTServerConnectionIsCommCenterSupported` in this runtime
  is `mov w0,#1; ret` (always "supported"), but there is no CommCenter
  (`com.apple.commcenter.coretelephony.xpc`), so the NSXPC connect blocks in a
  dispatch barrier. A minimal probe (`xpcprobe.m`) shows a sync XPC to a
  missing service returns an error dictionary promptly, so the XPC layer is
  fine; the CT client's dispatch sync is the hang.
- **21**: `port/syncxpc/ct-nosupport.c` patches
  `_CTServerConnectionIsCommCenterSupported` (`0x1dd9865e4`) to `mov w0,#0;
  ret` — the true state of this environment — and is loaded into lsd and
  installd. The CoreTelephony wait disappears from the scan stack (installd is
  back in `MIGlobalConfiguration`/`CFBundle` work), but the rebuild scan of the
  runtime app trees (CoreServices 5,128 files / 67 Info.plists, Applications
  65,142 files / 374 Info.plists) still needs more than 25 minutes.

So the current blocker is the **duration of the LaunchServices rebuild scan**,
not a deadlock. Experiment 22 runs 3600 s with the CT fix.

## Active patches / workarounds (know what is still fake)

| Where | What | Status |
| --- | --- | --- |
| `scripts/run-live-node.mjs` | `cmMountDB`: tmpfs over `data/Library/MobileContainerManager`, seeded from disk, `-shm` removed; `LIVE_CM_TMPFS=none/all` overrides | **keep** (real fix for the 9p mmap contract) |
| `port/mallocshim/mallocshim.c` | **thread-safe CAS bump allocator** | **adopted**; fixes the BaseBoard metadata crash, fixture passes (md5 `3a92a1f7aae73780bfc95e0193bba2f0`) |
| `port/mallocshim/mallocshim.c` | abort/BRK suppression, TBI/LDAPR emulation, configd/firehose patches | keep; abort/BRK suppression still turns assertions into later corruption — re-evaluate per crash |
| `port/ls-container/ls-container.m` | journal-recovery skip | still default; re-test independently |
| `port/ls-container/ls-container.m` | seeded `userContainerURL` | opt-in only (`SIMUWEB_LS_SEED_CONTAINER`) |
| `port/ls-container/ls-container.m` | `__LSDatabaseWaitForSeeding` flag patch | opt-in only (`SIMUWEB_LS_DBWAIT_PATCH`) |
| `port/simshel/simshel.c` | `waitForDataMigration` → NO; FBS/LS/BaseBoard patches | still loaded; re-evaluate |
| crash-record channel (`/dev/shm/cm-crash.<pid>.bin`, BRK pc, fp chain) | diagnostic builds (`/tmp/mallocshim-crashrec.dylib`, `/tmp/mallocshim-framechain2.dylib`) | not for `Bootstrap.Child`; the fp chain must only run on the fatal path (a top-of-handler walk caused a signal storm) |

## Reproduce

Runtime root:

```
/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot
```

Minimal CM+lsd harness (fast, ~2-8 min to first result):

```
bash experiments/2026-12-07-cm-crash/run-07.sh     # Phase 2 seeding test
bash experiments/2026-12-07-cm-crash/run-05.sh     # CM stability control
```

Full stack (display + SpringBoard, ~25 min):

```
bash experiments/2026-12-07-cm-crash/run-10.sh   # atomic allocator (best)
bash experiments/2026-12-07-cm-crash/run-11.sh   # same, reproducibility + wait stack
bash experiments/2026-12-07-cm-crash/run-09.sh   # racy allocator control
```

Fixture re-check (unchanged path, no launchd_sim), run after the harness
changes (`experiments/2026-12-07-cm-crash/run-fixture.log`) and again with the
atomic allocator (`run-fixture-atomic.log`):

```
SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0
LIVE_NODE fixture_frames=900 distinct=900 sec=30.0 fps=30.0 ring_seq=900
LIVE_NODE_PASS
```

Work trees: `/tmp/opencode/simuweb-cmmin.1` (mini), `/tmp/opencode/simuweb-full.5`
(current full, atomic allocator, gated ls-container; its installd plists were
restored after experiment 14, logs cleaned before each run). `simuweb-full.1`
is the pristine full clone; `simuweb-full.4` is the atomic-allocator run tree. Harness pieces:

- `device-a64/LaunchDaemons-min/` + `launchd_bootstrap_min.plist` +
  `run-launchd-boot-min.sh` (mini stack: system CM, user CM, cfprefsd, notifyd,
  lsd; no backboardd/metal/SpringBoard);
- `scripts/symbolize-dserver-fault.py RUN.log` symbolizes dserver fault records
  against the exact 27.2 cache;
- `sb-snap.sh` records the lsd seeding flag (`sb-snap/seed-flag`) and a
  one-shot SpringBoard main-thread unwind (`sb-snap/sb-now.unwind`).

## Next highest-value experiments

1. **Long run to finish the rebuild scan** (experiment 22, 3600 s): best
   config plus the CoreTelephony "no CommCenter" fix. If the scan and CSStore
   write finish, lsd answers `__LSCopyServerStore`, SpringBoard leaves
   `gSessionLock`, and the next gate / first CA commit becomes visible.
2. **Or make the genuine csstore acceptable**: locate the
   `LSDatabaseNeedsUpdate`/`LSDBHeader` staleness condition (or the user
   container identity churn) that forces a full rebuild on every boot. The
   4 MB csstore in `data/var/db/lsd` is genuine; the user container returned by
   MCM changes each boot because the references DB is on tmpfs.
3. **First CA transaction**: after the store clears, trace SpringBoard scene →
   CA transaction → render server → Metal → simfb; confirm a numbered
   `simfb: frame` and decode it.
4. Re-evaluate the remaining bypasses (journal-recovery skip,
   `waitForDataMigration`, abort/BRK suppression) against the now-genuine path,
   and adopt the atomic allocator in the repo payload shims after the A/B.

## Do not redo

- Seeded LS container URL / DB-wait flag as *fixes*: they are opt-in
  diagnostics now; the CM was the dependency.
- `LIVE_CPUS>1` for the full stack (launchd_sim dies).
- `boost`/assert-suppression experiments without checking what assert fires:
  suppressing abort/BRK converts a fatal assertion into later memory
  corruption (this is how the MCM error path produced a corrupted URL).
- Crash-record dylib in the global child env (launchd_sim SIGABRT).
- Stale ring/log evidence; each run needs a fresh `simfb.ring`.


## Dual-track status (2026-12-13)

- WASM product track: run-147 (both `setIconModel:` swizzles) SIGSEGV'd in
  Foundation/cache on a tagged pointer; the floating-dock no-op is the likely
  cause. The icon-model skip is off for run-148.
- Run-148 (in flight) adds a tmpfs `WatchPaths` speedup: the harness creates
  `/dev/shm/display-ready` in the launchd_sim namespace and the loader job
  watches it, so SpringBoard should start ~30 s after the display instead of
  waiting for the 600 s interval. `StartInterval=600` remains as fallback.
- Native arm64 track: QEMU/HVF Debian 13 arm64, 4 vCPU/4 GB, boots in seconds;
  virtio-9p shares work; Darling shell/mldr work; `launchd_sim` starts but
  SIGSEGVs early after `MALLOCSHIM-BRK-SKIP` traps (native kernel vs unkernel
  TBI/BRK semantics). Paused; setup kept at `/tmp/opencode/native` and
  `/tmp/opencode/simuweb-native.1`.
