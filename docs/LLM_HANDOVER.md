# SimuWeb — LLM handover (real SpringBoard under unkernel)

Updated 2026-12-06. This file is for the next agent/LLM picking up the **real
SpringBoard** path. It is deliberately short and actionable; the long evidence
log is `docs/GOAL.md`, and the older project handoff is
`SIMUWEB-HANDOFF.txt`.

> **Latest pick-up (15:37):** read `docs/LLM_HANDOVER_NEXT.md` first. It has
> the current display-up state, the memory-pressure/firehose/configd fixes, the
> in-flight validation run, and the next three actions.

## Goal / acceptance

1. Keep the **verified fixture path** intact: 900 frames, 30 FPS, 91-pixel
   Metal clear (`SIMUWEB_FPS frames=900 distinct=900 ... fps=30.0`).
2. Get **real iOS 27.2 SpringBoard** (and real system apps) running under the
   unkernel/WASM runtime and produce a live `simfb: frame`.
3. **Do not fake a frame**: blank/backboardd-only output or a mock shell does
   not count. A real SpringBoard/system-app frame must come from the actual
   render path.
4. Work only on the unkernel/WASM SpringBoard path while doing this.

## Where things live

- Repo: `/Users/alex/Development/SimuWeb` (not a git repo; changes are files on
  disk).
- Live work copy used by the harness (persistent between runs):
  `/var/folders/ky/sh2c6ccs2kv3sbx_347vnbcm0000gn/T/opencode/simuweb-live-libcpp.aWxd7t`
  (referred to below as `$W7`). **Caveat (Dec 6):** `$W7` has been pruned —
  its `darling-x86sim` is ~98 MB (missing `libexec/darling/sbin/launchd` and
  ~196 MB of prefix files) and `x86sim-payload` is ~596 KB. Use a complete
  install from `.simuweb-x86/unkernel` and overlay `$W7/device-a64` plus the
  memory-pressure file (below). The current verified combination is:
  `cp -cR .simuweb-x86/unkernel <work>; cp -cR $W7/device-a64 <work>/device-a64;
  touch <work>/device-a64/data/var/run/memory_warning_simulation`.
- Repo mirror of the runtime payload: `.simuweb-x86/unkernel/`.
- Runtime root:
  `/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot`
- Harness: `scripts/run-live-node.sh` + `scripts/run-live-node.mjs`.
- Shims: `port/mallocshim/mallocshim.c` (main), plus
  `.simuweb-x86/unkernel/x86sim-payload/host/simshim/compat/simshim.c`.
- In-repo dserver patch source:
  `docs/patches/darlingserver-live-tbi.patch` (also `darlingserver-*.patch`).
- Evidence: `artifacts/live-node-*.log`; status/evidence log: `docs/GOAL.md`.

## Current state after the December 6 runtime checks

### Working
- launchd_sim boot under the unkernel VM; backboardd creates the
  `1206x2622` simfb display and swapchain (`simfb: display 1`,
  `simfb: swapchain 1206x2622 mode 2 display 1`).
- With `device-a64/data/var/run/memory_warning_simulation` present (see the
  December 6 memory-pressure finding below), SpringBoard survives the boot
  holds, backboardd loads SimulatorHID + SimFramebuffer, and the display stays
  up. `artifacts/live-node-exit-trace4.log` and
  `artifacts/live-node-exit-trace6-fresh.log` are the current references.
- Service graph can stay up: backboardd, runningboardd, lsd, cfprefsd,
  metalhostd, notifyd, logd, SpringBoard.
- SpringBoard gets through dyld, maps essentially all frameworks, runs
  mallocshim/simshim, installs `ICRIconLayer`, creates dispatch workqueue
  threads.

### Open issues
- **No `simfb: frame`.** The display now initializes (`simfb: display 1`,
  `simfb: swapchain 1206x2622 mode 2 display 1`) and SpringBoard stays alive,
  but the ring remains at sequence 1 and no present appears within the 440 s
  budget. SpringBoard's main thread is still in the dserver/libdispatch
  receive wait (`dserver_rpc_hooks_receive_message+0x44`) and the process is
  still finishing boot (getdirentries/openat of `.lproj`/framework resources)
  when the harness timeout hits. The next useful run is a longer post-migration
  boot (see below), not another exit trace.
- **SpringBoard `exit(0)` is a one-time relaunch, not the blocker.** It
  reproduces on a workdir that has first-boot DataMigration and/or a prior
  crashed-SpringBoard state (`artifacts/live-node-exit-trace4.log`, PID 60 at
  10:07:17, replacement 351). A fresh workdir
  (`artifacts/live-node-exit-trace6-fresh.log`) and the post-exit workdir
  (`artifacts/live-node-exit-trace5.log`) did not relaunch. The reproducing run
  used an `_exit`-interposed shim and logged no `MALLOCSHIM-EXIT-CALL`, which
  rules out SpringBoard.framework's two direct `_exit` sites (language block
  `+0xa5ac`, display-item protobuf `+0x123b6c`). `SpringBoard.app` tail-branches
  to `_SBSystemAppMain` and the framework imports no `exit`, so a return from
  `_SBSystemAppMain` reaches the CRT's `exit(0)`. The shim now interposes
  `exit`/`_exit`/`_Exit` with caller + all-thread logging if it recurs.
- **configd_sim and lsd still crash-loop with SIGSEGV.**
- **Sampler/exit count:** the 75 `MALLOCSHIM-SAMPLE` records in the 09:02 run
  are the `SIMUWEB_STALLSAMPLE` alarm path (cap 90, every 2 s), not the
  eight-sample `_exit(0)` path; they span ~150 s and match the process life.
  Do not use the sample count as exit evidence.

### SpringBoard diagnostics
- `shim_libkernel_init` now captures `executable_path` from `apple` before
  synthesizing the environment. `diag2` logged `MALLOCSHIM-SAMPLE-ARMED`
  and nine SpringBoard samples. Both icon hook installation markers appeared.
  Neither soft-fallback invocation marker appeared.
- The final three samples land in Darling's `linux_syscall`, with LR in
  `dserver_rpc_hooks_receive_message+0x44`. The hold-7 stack identifies
  `dserver_rpc_explicit_semaphore_timedwait+0x140` as the caller. The main
  thread is in Linux `recvmsg` on FD 1023 after `launchd_sim` exited. The
  higher-level waiter and whether it was retrying remain unresolved.
- An isolated 500 ms Mach semaphore wait returned the expected timeout in
  502.2 ms (`artifacts/live-node-timedwait-probe.log`).

### December 6 memory-pressure crash (root cause of the 2-workqueue/SIGSEGV state)

`SIMULATOR_MEMORY_WARNINGS` points at
`/Volumes/SystemRoot/work/device-a64/data/var/run/memory_warning_simulation`.
libdispatch's `_dispatch_ios_simulator_memorypressure_init`
(`libdispatch+0x280a0`) opens it. When the file is missing, the cold handler
at `libdispatch+0x3a86c` reads `*__error()` via `pthread_getspecific(1)`;
that TSD slot returned `0x407` in this guest, so `ldrsw x8,[x0]` at
`libdispatch+0x3a87c` faulted (`signal 11 fault=0x407`). SpringBoard died
after two workqueues; backboardd sat in `__linux_futex_reterr` and never
created the display. `artifacts/live-node-exit-trace3-faults.log` has the
dserver fault trace and stack.

The clean repo payload ships the empty file; `$W7/device-a64` does not.
`scripts/run-live-node.mjs` now creates it if absent, so this cannot silently
recur. With it present: `simfb: display 1`, SimulatorHID/SimFramebuffer
loaded, SpringBoard survives the holds (trace4/trace6).
- A separate SpringBoard crash occurs during image loading with launchd
  alive. Native stacks from both builds reach `__stack_chk_fail` via
  libdispatch's `firehose_client_reconnect`. The patched Mach error paths
  also lead to that call. The replacement SpringBoard instance continued
  dyld/image loading in the 420 s SQLite-fix run. Backboardd opened its
  swapchain, with zero presents and no ring.

## Binary patches and shim builds

### darlingserver (ELF aarch64, with debug info)
`darlingserver` md5 = `f831338bb087783c3b096a87f0e2e925` in the live `$W7`
copy and repo mirror.

Backups in `$W7/darling-x86sim/bin/`:
- `darlingserver.orig` (before the SIGABRT trampoline)
- `darlingserver.orig-prealltbi` (before the all-process TBI gate removal)

Patches:
1. `Thread::sendSignal` (`__TEXT+0xc2ee0`) branches to a cave at `+0x1ec0c`
   that returns immediately for signal 6 (SIGABRT) and otherwise restores
   `w19` and continues. SIGRTMIN (34/35) suspend/interrupt signals still flow.
2. TBI emulation gates widened (NOPs):
   - `__TEXT+0xc6a54`: was `b.ne` requiring fault top byte == `0xc0`.
   - `__TEXT+0xc6af8`: was `cbz` requiring `/proc/<pid>/comm` to contain
     `SpringBoard`.
   The emulation handles `(insn & 0xffc00000) == 0xf9400000`
   (`ldr x`, unsigned offset), masks the top byte, loads 8 bytes with
   `process_vm_readv`, writes the destination reg + pc, and returns without
   delivering the signal. Other load/store widths are not emulated there.

### mallocshim (`mallocshim.dylib`, arm64 iOS-simulator dylib)
The repo mirror uses the build with the sampler and SQLite zone default
(`3f875e4cc0dd093c616e2c1283e5168a`). The original `$W7` retains the diag1
build (`311ae0b63fb662b8e460372c3628c798`). Diag2 used an isolated copy at
`/tmp/simuweb-diag2.TuKZXb`.

A December 6 diagnostic build from the current source is
`d78e93a3f8a35fd3ed705fd068929d90` (build with the command in "How to run";
the build is not byte-reproducible, so rebuild rather than hunt for that hash).
It adds SpringBoard-gated `exit`/`_exit`/`_Exit` interposers plus the existing
SQLite-zone and firehose-fallback code. The tracer logs
`MALLOCSHIM-EXIT-CALL which=<exit|_exit> code=<n>`,
`MALLOCSHIM-EXIT-RET <lr>`, `MALLOCSHIM-EXIT-BT <frame lr>...`, and
`MALLOCSHIM-EXIT-THREADS/-THREAD` with every thread's pc/lr/sp/fp. Exit tracing
only runs when `g_exe_path` contains `SpringBoard`; it is otherwise inert. The
900-frame UIKit fixture has not been re-run with this build, but the additions
do not touch allocation or image-patching paths.

Contains, in addition to the older malloc/ldapr/fp16/fbs/GS work:
- `MALLOCSHIM-ABORT-BT`: frame walk in the `pthread_kill` interposer for
  SIGABRT, to reveal the daemon abort caller.
- `SIMUWEB_ICON_SOFT=1` is in the synthesized guest environment
  (`build_environ`). mallocshim also defaults soft mode on for SpringBoard.
- With `SIMUWEB_STALLSAMPLE` set, `alarm_handler` logs
  `MALLOCSHIM-SAMPLE pc/lr/sp/fp` every 2 s for up to 90 samples. The
  new build enables the SpringBoard-only flag before startup.

## How to run / reproduce

For the sampler fix, rebuild into `$W7` using the command below while that
copy is idle, or use an isolated copy with the verified shim. From the repo:

```sh
W7=/var/folders/ky/sh2c6ccs2kv3sbx_347vnbcm0000gn/T/opencode/simuweb-live-libcpp.aWxd7t
SIMUWEB_RUNTIME_ROOT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot" \
LIVE_WORK="$W7" LIVE_CPUS=1 LIVE_SECS=300 LIVE_HOLD=180 LIVE_WATCH=1 LIVE_DIAG=1 \
LIVE_CONSOLE=/dev/shm/live-console.log \
LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img" \
LIVE_LOG=artifacts/live-node-diag3.log \
bash scripts/run-live-node.sh
```

Notes:
- `LIVE_SECS` is the boot `timeout`; the hold loop runs **after** it, and the
  guest processes survive as orphans, which is why `SpringBoard=1` can still
  appear during holds. Give a long `LIVE_HOLD` to watch a late stall.
- `LIVE_TRACE_FAULTS=1` sets `DSERVER_TRACE_FAULTS=1`: dserver logs
  `signal 11 pc/lr/sp/fault`, pc-map, fault-map and a stack for every
  SIGSEGV/SIGBUS that reaches `Thread::processSignal`.
- `LIVE_DSERVER_LOG=calls` (or `thread`) adds dserver RPC logging.
- `X86SIM_A64_FAULTLOG=1` in `$W7/device-a64/sim.env` makes the translator
  log guest/native faults. It is currently removed for speed.
- `SIMFB_RING` in `sim.env` is overridden by `run-launchd-boot.sh` to
  `/Volumes/SystemRoot/work/simfb.ring` = `$W7/simfb.ring`.

Rebuild/deploy mallocshim (do this only when no run is live):

```sh
xcrun --sdk iphonesimulator clang -target arm64-apple-ios17.0-simulator \
  -dynamiclib -O2 -o /tmp/mallocshim.dylib port/mallocshim/mallocshim.c \
  -undefined dynamic_lookup
cp /tmp/mallocshim.dylib "$W7/mallocshim.dylib"
cp /tmp/mallocshim.dylib .simuweb-x86/unkernel/mallocshim.dylib
```

Decode a frame (when one exists):

```sh
python3 scripts/simfb-ring-to-png.py "$W7/simfb.ring" artifacts/sb.png
# default flips rows bottom-up; use --no-flip if needed
```

## Diagnostics that already exist

- `sb-snap.sh` (inside the guest, run by the harness) copies SpringBoard and
  daemon stderr from `/proc/<pid>/root/dev/shm/...` into `$W7/sb-snap`, plus
  `/proc` status, syscall, stack, and fds. Check `configd_sim.log` and
  `lsd-fd2.log` directly. The harness's final report omits those snapshot
  contents, and later runs can replace them. `SBWATCH` can repeat the last
  snapshot after exit. Use the hold checks to confirm process liveness.
- `dump-live-tasks.sh` prints `ps`, `/proc/<pid>/io`, per-thread state/syscall,
  `ptrace-pc`, guest stack words, and executable maps. Use the map from the
  same hold to resolve the PC and LR. For the diag2 hold-7 stack:

  ```sh
  atos -arch arm64 \
    -o "$W7/darling-x86sim/libexec/darling/usr/lib/system/libsystem_kernel.dylib" \
    -l 0x6ac000000 0x6ac0454d0 0x6ac08ce10 0x6ac0a3d08
  ```

- dserver fault tracer (`DSERVER_TRACE_FAULTS`) prints `pc-map`/`fault-map`.
- x86Sim abort breadcrumbs would go to `$X86SIM_SCRATCH/abrt-<pid>-<tid>.txt`
  (`X86SIM_SCRATCH=/work/scratch`), but none have appeared for the current
  aborts.

## Hard-won lessons / gotchas

- **Never overwrite `mallocshim.dylib` or the dserver binary while a VM run is
  live.** They are mmap'd from the 9p work mount; changing the file can SIGBUS
  or corrupt the running process. Wait for the run to finish.
- The guest environment is synthesized by mallocshim's `build_environ`; the
  host `sim.env` is **not** automatically visible to guest `getenv()`. Add any
  new `SIMUWEB_*` flag to `build_environ` (or default it in the shim).
- Interposition cannot redirect libsystem-internal calls; the shared-cache
  `abort`/`__abort_with_payload` bodies are patched instead.
- The dserver `sendSignal` SIGABRT skip does **not** stop the intermittent
  launchd_sim host abort; the abort is not a guest `pthread_kill` RPC (a
  `DSERVER_LOG_CATEGORIES=calls` run logged zero such calls).
- Making `abort()` return is undefined: it is what pushes the daemons into
  their follow-on SIGSEGV. Prefer finding/fixing the abort cause over more
  suppression.
- The prebuilt dserver is not stripped: symbols and DWARF are present, and
  `__TEXT` vaddr == file offset, so binary patches are straightforward with
  `xcrun llvm-objdump` / `xxd`.
- The dserver TBI emulation is `ldr x` only. If a new fault is e.g. `ldr w`,
  `ldrsw`, a pair, or SIMD, that is a different bug.

## Immediate next steps (in order)

1. **Get past the receive wait with a longer post-migration boot.** Use a fresh
   complete install + `$W7/device-a64` + the memory-pressure file, then
   `LIVE_SECS=900 LIVE_HOLD=60` (the display is already created in the 440 s
   runs; SpringBoard is still doing `getdirentries64`/`openat` resource I/O at
   the timeout). Consider `LIVE_STAGE_HOT=1` only after adding a
   `hot-paths.txt`, to remove 9p text-fault latency.
2. **When a present appears, decode it** with
   `scripts/simfb-ring-to-png.py` and record the numbered `simfb: frame`,
   ring sequence, and PNG in `docs/GOAL.md`.
3. **If SpringBoard `exit(0)` recurs**, read `MALLOCSHIM-EXIT-CALL`,
   `-EXIT-RET`, `-EXIT-BT` and `-EXIT-THREADS/THREAD` from
   `/dev/shm/com.apple.SpringBoard.log`. The tracer is SpringBoard-gated and
   reports the `exit`/`_exit` return address, frame chain, and every thread's
   pc/lr/sp/fp. A return address in `dyld_sim`/`libsystem_c` means
   `_SBSystemAppMain` returned; a SpringBoard address names the explicit site.
4. **Extend the firehose fallback** to all five failure exits listed in
   `docs/GOAL.md` (December 6 memory-pressure section) if a firehose
   `__stack_chk_fail` reappears. The deployed source still patches only
   `libdispatch+0x2b3dc`.
5. `configd_sim`/`lsd` SIGSEGV crash loops remain; they delay but no longer
   precede the SpringBoard exit path being studied.

## Evidence to cite

- `artifacts/live-node-exit-trace3-faults.log` is the dserver fault trace for
  the memory-pressure crash: `signal 11 pc=0x1e675e87c` (libdispatch
  `+0x3a87c`), `fault=0x407`, callers `+0x280dc`, `+0x1bfb8`, `+0x3fa0`,
  `+0x26bf4`, `+0x179d4`.
- `artifacts/live-node-exit-trace4.log` reached `simfb: display 1` and the
  swapchain, then recorded `com.apple.SpringBoard [60] exited due to exit(0)`
  at 10:07:17 and replacement `[351]` alive at both holds. This run used the
  `_exit`-interposed shim and logged no `MALLOCSHIM-EXIT-CALL`.
- `artifacts/live-node-exit-trace5.log` ran on the post-exit workdir and did
  not relaunch; `artifacts/live-node-exit-trace6-fresh.log` used a fresh
  workdir, reached the display, and did not relaunch.
- `artifacts/live-node-candidate-control.log` is the A/B control: the proven
  candidate dylib shows the same backboardd futex stall and SpringBoard death,
  so the exit tracer itself is inert.
- `artifacts/live-node-exit-trace2.log` used the stale repo-mirror plists
  (`RunAtLoad=false`, 30 s `loaduser`), did not start SpringBoard at boot, and
  produced no display; do not use the repo mirror's `device-a64` unchanged.
- `artifacts/live-node-sqlite-zone-control.log` reproduces the SQLite crash.
  `artifacts/live-node-sqlite-zone-schema.log` verifies allocation sizes
  and the 128-table schema with the fix. The same shim passes UIKit in
  `artifacts/live-node-sqlite-zone-fixture-retry.log`.
- `artifacts/live-node-springboard-sqlite-zone.log` is the 420 s live boot
  with the SQLite fix. The native SpringBoard crash stack is in
  `/tmp/simuweb-sampler-fixture.umBZVV/`, basename `springboard-fault.705`.
- `artifacts/live-node-diag2.log` reached `LIVE_NODE_DONE` in 340.2 s.
  See hold 7 and the final `MALLOCSHIM-SAMPLE` sequence in `===SBWATCH===`.
- `artifacts/live-node-launchd-abort-probe.log` records the child SIGABRT.
  The initial core and map are under `/tmp/simuweb-sampler-fixture.umBZVV/`
  with basename `launchd-abort.280`. The core kept ELF notes for signal
  and register evidence.
- `artifacts/live-node-launchd-stack-probe.log` captured the repeat launchd
  abort. The native stack, core notes and maps in the same directory use
  basename `launchd-stack.285`.
- `artifacts/live-node-launchd-nofile-probe.log` and
  `artifacts/live-node-launchd-nofile-long.log` used the 4096 limit. Both
  reached the harness timeout. The latter started without a ring and
  never created one.
- `artifacts/live-node-allocator-nofile.log` records the allocator
  experiment's launchd SIGSEGV before SpringBoard started. The experimental
  source is preserved under `/tmp/simuweb-bump-probe.sWqoEL/`.
- `artifacts/live-node-sampler-nofile.log` verifies the normal runner with
  `LIVE_LAUNCHD_NOFILE=4096`, `LAUNCHD_RC=137`, and SpringBoard present at
  both holds. The clean ring path remained absent.
- `artifacts/live-node-diag1.log` reached `LIVE_NODE_DONE` at 341.5 s. See
  `LAUNCHD_RC`, holds 7–9, `===SBWATCH===` and `===LAUNCHDLOG===`. The raw
  SpringBoard and configd snapshots are `$W7/sb-snap/sb-688.log` and
  `$W7/sb-snap/configd_sim.log`. `docs/GOAL.md` records the relevant
  configd frames and disassembly.
- `artifacts/live-node-alltbi-200.log`: all-process TBI enabled; graph stayed
  up through all holds; backboardd swapchain; `frames=0`.
- `artifacts/live-node-alltbi-long.log`: 838.3 s elapsed. `SBWATCH` repeated
  the 5824-byte snapshot at poll indices 80–460, while `rchar` increased
  across the live hold samples. SpringBoard disappeared after
  `launchd_sim` exited 134. `frames=0`.
- `artifacts/live-node-faulttrace.log`: `DSERVER_TRACE_FAULTS` evidence that
  SpringBoard/backboardd faults are top-byte-tagged `ldr x` (e.g.
  `pc=0x1c1821770 fault=0xc0...`), plus a genuine wild pointer at
  `pc=0x1c007f290 fault=0x6e756f6320737961` ("as you con").
- `artifacts/live-node-dserver-noabrt-300.log`: SIGABRT trampoline effect
  (abort/SIGTRAP cascade largely gone; daemons shifted to SIGSEGV).
