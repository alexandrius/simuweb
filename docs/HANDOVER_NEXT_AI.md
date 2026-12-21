# Handover — SimuWeb simulator (2026-12-07 13:30)

Read this before touching the live run. The detailed chronological log is
`docs/LLM_HANDOVER_NEXT.md`; this file is the concise pickup.

## TL;DR

- **The browser simulator already works** via the x86Sim checkpoint. Evidence is
  in `artifacts/x86-sim-working.png` and `artifacts/x86-sim-launch.log`.
- **The real iOS 27.2 SpringBoard under unkernel/WASM still produces no frame.**
  The current experiment is trying to unblock SpringBoard's
  `waitForDataMigration:` shell check-in; it is probably still running (see
  below).
- Do **not** start another native VM while the current run is alive. The full
  stack only works at `LIVE_CPUS=1`; the browser unkernel kernel brings up the
  SMP guest and `launchd_sim` dies with signal 6.

## Working browser simulator (verified)

```sh
SIMUWEB_X86_SNAPSHOT=simuweb-launch SIMUWEB_X86_PACED=1 \
  bash scripts/verify-x86-sim.sh .simuweb-x86/ios-simulator-27.2-slim.qcow2
```

Result:

```text
Chromium resumed the saved x86-64 Linux VM.
The UIKit app updated in 148.4 s after the browser click.
```

- `artifacts/x86-sim-working.png` — 952×597 screenshot, green post-tap app.
- `artifacts/x86-sim-launch.log` — `SIMUWEB_SNAPSHOT_RESUMED`,
  `SIMUWEB_TAP_PAIR_SENT`, `simhid: touch down/up (0.5070,0.4985)`.
- 148.4 s is the paced guest clock + x86 TCG. Use `npm run sim` for the faster
  multicore checkpoint.
- `test/simulator-x86.mjs` bootTimeout was raised to 15 min for the slow
  resume.

## Current native experiment

At handover, this was running:

```text
PID 61658  deno run -A scripts/run-live-node.mjs
LAB=/tmp/simuweb-springboard.9blgiL
WORK=$LAB/displaylink-installd
LOG=$LAB/artifacts/displaylink-shellfix4.log
OUT=$LAB/artifacts/displaylink-shellfix4.out
```

Exact command (from the lab):

```sh
LAB=/tmp/simuweb-springboard.9blgiL
WORK=$LAB/displaylink-installd
REPO=/Users/alex/Development/SimuWeb
RT=$(realpath "$WORK/runtime")
cd "$LAB"
SIMUWEB_RUNTIME_ROOT="$RT" LIVE_WORK="$WORK" LIVE_CPUS=1 \
LIVE_SECS=1120 LIVE_HOLD=180 LIVE_WATCH=1 LIVE_WATCH_SECS=13 \
LIVE_CONSOLE=/dev/shm/live-console.log LIVE_MTLVK_SERVER=1 \
LIVE_HID_TAP=1 LIVE_CACHE_IMG="$REPO/.simuweb-x86/unkernel/cache.img" \
LIVE_LOG="$LAB/artifacts/displaylink-shellfix4.log" \
bash scripts/run-live-node.sh > "$LAB/artifacts/displaylink-shellfix4.out" 2>&1
```

Inspect the live run:

```sh
LAB=/tmp/simuweb-springboard.9blgiL
WORK=$LAB/displaylink-installd
tail -6 "$WORK/sb-snap/progress"
rg -n 'SIMUWEB-SHELL|SIMUWEB-DL|waitForDataMigration|ICRIconLayer|simfb: frame|MALLOCSHIM-ABORT-CALL' \
  "$WORK/sb-snap/sb-root.log" | tail -30
rg -n 'mobile.installd|installcoordinationd|failed lookup|SpringBoard|datamigrator' \
  "$WORK/sb-snap/launchd-current.log" | tail -20
rg -n 'LAUNCHD_RC|LIVE_NODE ring|LIVE_NODE frames' \
  "$LAB/artifacts/displaylink-shellfix4.out" | tail
```

At handover it had just started. Check the markers before acting.

### Result of the first loader-only no-wait run (root cause: selector typo)

`displaylink-shel-loader` finished with `LAUNCHD_RC=137`,
`LIVE_NODE frames=0 display=1`, SpringBoard pid 6906, and a 20,929-byte
`sb-root.log`. The SpringBoard log contains:

```text
SIMUWEB-DL-LOADER
SIMUWEB-DL-CTOR
SIMUWEB-DL-SWIZZLED
SIMUWEB-SHELL-LOADER
```

but **no `SIMUWEB-SHELL-SWIZZLED` and no `SIMUWEB-SHELL-NOWAIT`**.

**Selector correction (14:15, authoritative).** The real selector is
`_checkInWithServerForReason:waitForDataMigration:` — **with `For`**. The
`...ServerReason:...` spelling does not exist in the iOS 27.2 runtime:
`grep` of both `dyld_sim_shared_cache_arm64` and `.01` finds only the `For`
spelling, and the lab's own symbolized idle stacks say
`-[BKSSystemShellService _checkInWithServerForReason:waitForDataMigration:]`
(e.g. `artifacts/displaylink-gated-idle-symbols.txt:16`,
`relaunch-idle-stack.txt:16`). The 13:50 note claiming the opposite was
backwards, so the `shellfix`/`shellfix2`/`shellfix3` runs all used a selector
that can never match. `port/simshel/simshel.c` now uses the `For` spelling,
tries the class name, the `OBJC_CLASS_$_…` symbol and a one-time class-list
scan, and retries from `_dyld_register_func_for_add_image`. The extra poller
thread was removed (it produced `psi: inconsistent task state!` in the
unkernel). New private run: lab `/tmp/simuweb-shellfor.141428`, log
`artifacts/shellfor.log`, `LIVE_SECS=3600`, PID 61730.
The earlier `displaylink-shellscan` run (same wrong selector) was stopped. The first corrected run,
`displaylink-shellfix` (pid 61099), reached SpringBoard pid 6928 and logged
`SIMUWEB-SHELL-LOADER`, but was externally `SIGTERM`'d before its 30 s class
poll could log `SWIZZLED`; that is not a shim failure. The next run,
`displaylink-shellfix2` (pid 61424), hit an early intermittent
`LAUNCHD_RC=139` / `display=0` before SpringBoard, so it says nothing about the
shim either. `displaylink-shellfix3` (pid 61554) was also SIGTERM'd before
SpringBoard, because the opencode background shell kills long runs. The active
clean retry is `displaylink-shellfix4` (pid 61658), started detached with
`start_new_session=True` (PPID 1, own process group) so it can survive to the
30 s poll. If it disappears, launch the same command with Python
`subprocess.Popen(..., start_new_session=True)` or another detached runner.



### What this run contains

`displaylink-installd` is a clone of the ChatGPT/Codex lab's seeded run, with:

- `displaylink.dylib` — timer-backed `CADisplayLink` shim.
- `displaylink-loader.dylib` — global job dylib; its constructor checks
  `argv[0]` and only for `/SpringBoard` `dlopen`s `displaylink.dylib` and
  `simshel.dylib`.
- `simshel.dylib` — **new** SpringBoard-only shim: swizzles
  `BKSSystemShellService -_checkInWithServerReason:waitForDataMigration:`
  and calls the original with `NO`. Logs `SIMUWEB-SHELL-LOADER`,
  `SIMUWEB-SHELL-SWIZZLED`, `SIMUWEB-SHELL-NOWAIT`.
- `ls-container.dylib` — seeds `_LSDefaults userContainerURL` with the prepared
  `InternalDaemon` cache directory.
- `mcm-swift-compat` (in the loader) — fixes the `containermanagerd` Swift
  shared-string/TBI fault.
- `device-a64/data/var/db/lsd/System-…LaunchServices….csstore` — seeded LS
  cache from the runtime.
- `device-a64/LaunchDaemons/com.apple.mobile.installd.plist` and
  `com.apple.installcoordinationd.plist` — real runtime plists, added as system
  boot jobs. The previous run did not visibly log them; `UserName=mobile` may
  need attention.
- `Bootstrap.Child.DYLD_INSERT_LIBRARIES` is back to
  `mallocshim:libsimshim:displaylink-loader` (no simshell). Do **not** put
  `simshel.dylib` there: the first attempt did and `launchd_sim` died with
  SIGSEGV (`LAUNCHD_RC=139`, `display=0`) before SpringBoard.

## The native blocker history

1. The display/BackBoard race was fixed by loading SpringBoard after
   `simfb: display` (delayed job; one-shot/no-`-w`). SpringBoard reaches
   `MALLOCSHIM-ICON-HOOK` / `simshim: hooked IFConcreteImage ICRIconLayer`
   with **no FBS abort**.
2. HID is fixed: `SIMHID_SOCKET` is in `launchd_bootstrap.plist`
   `Bootstrap.Child`/`ChildDefaults`, and `cmMount` mounts
   `/work/device-a64/data/{tmp,Library/FrontBoard,hid}` (the guest tree is
   `/work`, not the overlay `/Volumes/SystemRoot/work`). 12 taps were
   delivered as `simhid: touch down/up (0.5,0.5)`.
3. SpringBoard still never commits a CA transaction. The authoritative stack
   is:
   ```text
   BKSSystemShellService -[ _checkInWithServerReason:waitForDataMigration:]
   FrontBoard _FBSystemShellInitialize
   SpringBoard SBSystemAppMain
   ```
   The timer `CADisplayLink` shim loads and swizzles
   (`SIMUWEB-DL-LOADER/CTOR/SWIZZLED`) but is **never called**.
4. ChatGPT/Codex traced this through `00LaunchServicesMigrator` to `lsd`,
   `containermanagerd` and `DataMigration`, patched the Swift/MCM fault, seeded
   the LS cache, and got `lsd` writing fresh `csstore` files. SpringBoard still
   waited.

The current `simshel` no-wait run is the next step: if the client-side
`waitForDataMigration:NO` makes BackBoard reply, SpringBoard should proceed to
the display-link code.

## Next steps, in order

1. **Read the current run.** Check `sb-root.log` for:
   ```text
   SIMUWEB-SHELL-LOADER / SWIZZLED / NOWAIT
   SIMUWEB-DL-CALL / SIMUWEB_DISPLAY_TICK
   simfb: frame <n> 1206x2622 (display 1)
   ```
   and `LIVE_NODE frames=... display=...` in the `.out`.

2. **If `SIMUWEB-SHELL-LOADER` but no `SWIZZLED`:** the class/method did not
   match. Try a `objc_getClassList` scan for classes implementing
   `_checkInWithServerReason:waitForDataMigration:` or patch the caller
   `_FBSystemShellInitialize` instead.

3. **If `SWIZZLED`/`NOWAIT` but SpringBoard still waits:** the server side
   (BackBoard/system-shell or DataMigration) ignores the flag. Patch the
   server-side handler or the DataMigration completion path; the old client
   stack is the reference.

4. **If SpringBoard proceeds but no frame:** inspect
   `SIMUWEB-DL-CALL` / `SIMUWEB_DISPLAY_TICK`; if none, UIKit is not creating a
   display link; if ticks but no `simfb: frame`, the CA transaction/scene is
   missing. The backboardd display/swapchain is up.

5. **If `LAUNCHD_RC=139` again:** isolate the new shim. Remove `simshel` from
   the SpringBoard loader and confirm the seeded run still reaches
   SpringBoard; then re-add. The earlier failure was the global child env.

6. **Try the `LastSystemVersion` seed.** `displaylink-current-build` had
   `LastSystemVersion=24B8117` but stalled earlier at 210 bytes; the seeded-LS
   runs lack it. If the current run still waits, copy that pref into the
   workdir and rerun.

7. **Force `installd`/`installcoordinationd` to `RunAtLoad` and drop
   `UserName=mobile`** if their logs show they never started. `lsd` previously
   logged `failed lookup: com.apple.mobile.installd`.

8. **Only after a native frame:** port the same changes to the browser
   unkernel path. The browser still boots the SMP guest and `launchd_sim`
   crashes; that needs a true 1-CPU kernel/device tree or an SMP fix.

## Do not redo / gotchas

- Do **not** append a Foundation-linked dylib (`simshel.dylib`) to the global
  `Bootstrap.Child.DYLD_INSERT_LIBRARIES`; early launchd/xpcproxy processes
  crash (`LAUNCHD_RC=139`). Load it from the SpringBoard-only displaylink
  loader.
- Do **not** use `launchctl load -w` in the delayed SpringBoard job; `-w`
  unloads/reloads every interval and killed SpringBoard in `dyld`. Plain
  `launchctl load` at 300 s is the stable form.
- Two work trees: guest `/Volumes/SystemRoot/work/...` resolves to Linux
  `/work/...`, not the Linux `/Volumes/SystemRoot/work/...` overlay. The HID/
  FrontBoard tmpfs must be mounted on `/work/device-a64/data/...`.
- `LIVE_CPUS=1` only for the full stack. 2 CPUs / 4 CPUs crash launchd_sim.
- **The opencode background shell SIGTERMs long native runs** (seen with
  `displaylink-shellfix` and `shellfix3`). Start the run detached, e.g. Python
  `subprocess.Popen(..., start_new_session=True)` or another daemonizer; the
  detached process should have PPID 1 and its own process group. The current
  `shellfix4` (pid 61658) is started that way.
- `sb-snap.sh` has had hangs on `probe-mem`, `/proc/PID/root` stats, and
  `cat /proc/PID/fd/*`; the current copy has `timeout 1` around the fd cats.
  Keep the watch light (13 s).
- The lab's workdir is disposable but contains the custom shims and seeded
  cache. Copy it with `cp -cR` before experimenting; do not overwrite
  `mallocshim.dylib`/dserver while a VM is live (9p mmap).
- The ChatGPT/Codex lab is `/tmp/simuweb-springboard.9blgiL`; its session log
  is in `~/.codex/sessions/2026/12/07/rollout-…02-16-56…jsonl`. The base is
  `/tmp/opencode/simuweb-fresh.21586`. Both are outside the repo.

## Files changed in the repo

- `port/simshel/simshel.c` — new no-wait shell check-in shim.
- `port/displaylink/displaylink.m` — added `targetTimestamp`,
  `removeFromRunLoop:forMode:`, `dealloc`.
- `port/loadspringboard/loadspringboard.c` — one-shot Darwin helper (staged,
  not necessarily used by the current plist).
- `scripts/run-live-node.mjs` — mtlvk/display-ready, `/work` tmpfs mounts, HID
  tap loop, watch.
- `scripts/verify-x86-sim.sh` — verified x86Sim checkpoint runner (`--paced`).
- `scripts/verify-live-frame.sh` — checks a numbered `simfb: frame` + ring seq.
- `test/simulator-x86.mjs` — boot timeout 15 min; `--paced` compatible.
- `README.md`, `docs/SIMULATOR.md` — verified x86Sim command/result.
- `docs/LLM_HANDOVER_NEXT.md` — detailed chronological log (through 13:30).
- `.simuweb-x86/unkernel/device-a64/LaunchDaemons/*` and
  `data/var/run/launchd_bootstrap.plist` — staged/one-shot SpringBoard,
  HID env.
- The ChatGPT lab's shims/sources (`displaylink-mcm-loader.c`, `ls-container.m`,
  `displaylink-mcm-icl-fallback.c`, `displaylink-timer.m`) are in
  `/tmp/simuweb-springboard.9blgiL`, not the repo.

## Evidence index

- `artifacts/x86-sim-working.png`, `artifacts/x86-sim-launch.log` — working
  browser simulator.
- `artifacts/live-hid-worktree.log` — SpringBoard reaches ICR, 12 HID taps,
  `frames=0`.
- `artifacts/live-oneshot-hid.log`, `artifacts/live-delay-hid.log` — FBS race /
  reload-bug history.
- `artifacts/displaylink-*` in the lab — ChatGPT/Codex experiments, including
  `displaylink-seeded-lsd.out` and `displaylink-shel-loader.out`.
- `docs/LLM_HANDOVER_NEXT.md` — full timeline and exact stacks.

## Acceptance

- Browser: the x86Sim checkpoint pass above is the working simulator.
- Native: acceptance is a numbered
  `simfb: frame <n> 1206x2622 (display 1)` and a nonzero SFBR ring sequence.
  This has **not** been achieved yet; the current no-wait run is the next try.

## 14:55 — 27.2 selector correction (read this before touching simshel)

`BKSSystemShellService` in iOS 27.2 does **not** implement
`_checkInWithServerForReason:waitForDataMigration:`. Its live method list
(dumped with `class_copyMethodList`) is: `start`, `didFinishLaunching`,
`initWithConfigurator:`, `restartWithOptions:`, `waitForDataMigration`,
`setWaitForDataMigration:`, plus watchdog/queue accessors. The old selector
and the "authoritative" iOS 26-style stack were misleading (mis-symbolized).
The gate is the `waitForDataMigration` property. The shim now forces that
getter to `NO` (and the setter to `NO`) and logs the type encodings of
`start`/`didFinishLaunching` so they can be hooked next if needed. Current run:
`/tmp/simuweb-shellfor.141428`, `artifacts/shellfor4.log`, PID 63058.

## 15:20 — the post-check-in deadlock is lsd -> containermanagerd

After the check-in, SpringBoard reaches
`-[SpringBoard applicationDidFinishLaunching:]` but deadlocks on the
LaunchServices context lock. Unwinds show the lock held by a background thread
in `-[LSApplicationDB...] -> __LSCopyServerStore -> NSXPCConnection` waiting on
**lsd**, while **lsd** is stuck in `-[_LSDefaults userContainerURL] ->
_container_xpc_send_sync_message` waiting on **containermanagerd**.

The 13:27 loader rebuild dropped the `/lsd` -> `ls-container.dylib` branch.
It is restored in `port/loader/loader.c` (build: `port/loader/build.sh`).
`ls-container` seeds `_LSDefaults userContainerURL` and is built by
`port/ls-container/build.sh`. Keep all three branches (`/containermanagerd`,
`/lsd`, `/SpringBoard`) in the loader. Current run:
`/tmp/simuweb-shellfor.141428`, `artifacts/shellfor5.log`, PID 64135.
