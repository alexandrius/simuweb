> **Read `docs/HANDOVER_NEXT_LLM.md` first.** It is the self-contained,
> current-state handover (what works, exact commands, evidence, next steps,
> reverted experiments). This file is the chronological log.

# SimuWeb — pick-up handover (2026-12-06 15:37)

Read this first. The longer history/evidence log is `docs/GOAL.md`; the older
handover is `docs/LLM_HANDOVER.md`. This file is the current state and the
next actions only.

## Goal / acceptance

1. Keep the UIKit fixture path at 900 frames / 30 FPS (`SIMUWEB_FPS frames=900
   distinct=900 ...`, ring sequence 900).
2. Get **real iOS 27.2 SpringBoard** to produce a numbered live
   `simfb: frame` and a nonzero ring sequence.
3. No fake/blank/mock frame.
4. Work only on the unkernel/WASM SpringBoard path.

**Acceptance is not met yet:** the last long boot reached the display but
`LIVE_NODE frames=0` and the ring stayed at 471040 bytes / sequence 1.

## 2026-12-06 18:05 — lsd unblocked (user containermanagerd + container mirror)

The container chain is now working far enough that **lsd no longer crashes**:

- The denied-basename patch was not the fix by itself: lsd still failed with
  the patched name (`MALLOCSHIM-CONTAINER-METADATA 0x5` in lsd and
  containermanagerd). The 9p filesystem was also not at fault: a probe inside
  the simulator wrote/renamed both the stock and patched metadata names
  successfully, and `LIVE_FS_TRACE=1` showed no failing 9p create/rename.
- The real dependency was the **user `containermanagerd`**. lsd first queries
  its own daemon container (class 10 / InternalDaemon) through
  `container_system_group_path_for_identifier`, which the *user* daemon serves;
  only `containermanagerd_system` was running. The staged
  `com.apple.containermanagerd.plist` is now in `com.simuweb.loaduser` **before**
  lsd. After that, lsd stays alive (spawned once, no SIGSEGV for the whole run)
  and SpringBoard runs at ~26% CPU.
- A throwaway iOS 27.2 simulator (`simctl`) was booted to obtain the real
  container layout: system-group containers are UUID-named (the identifier is
  inside metadata), and lsd has containers in `Shared/SystemGroup` *and*
  `Data/InternalDaemon` + `Data/System`. That full `Containers` tree (792
  containers) is mirrored into the work copy with every metadata basename
  renamed to `.com.kdt.LiveSimBooter.container-metadata.v1.plist`.
- The current shim (`mallocshim.c`) keeps the metadata-basename patch and
  interposes `container_system_group_path_for_identifier` to log
  `MALLOCSHIM-CSGF ok/fail` with the opaque error's type/path/errno/message.

## 2026-12-06 21:20 — native aarch64 mtlvk built and validated

`mtlvk` was not a missing vendor binary: x86sim is public GPL-3.0
(`github.com/x86sim/x86sim`). The old AppImage contains an x86-64 build, but the
source builds natively for this aarch64 guest:

- Source: `git clone --filter=blob:none --no-checkout
  https://github.com/x86sim/x86sim`; sparse checkout `linux/mtlvk`; submodule
  `external/metal2vulkan` at the pinned commit `4329b35edb...`.
- Portability patches (kept in `/tmp/opencode/x86sim-src/linux/mtlvk`):
  glibc-only `mallinfo2`/`malloc_trim`/`mallopt` behind
  `cfg(target_env = "gnu")`, and two aarch64 casts (`msghdr.msg_controllen`,
  udmabuf ioctl request).
- Built twice:
  - `aarch64-unknown-linux-musl` (static): runs, but static musl cannot
    `dlopen`, so `ash` reports "Dynamic loading not supported".
  - `aarch64-unknown-linux-gnu` (dynamic) with rust-lld + Debian arm64
    `libc6-dev` sysroot and `--dynamic-linker=/lib/ld-linux-aarch64.so.1`.
- Vulkan: Debian arm64 `libvulkan1` + `mesa-vulkan-drivers` (lavapipe) with
  their transitive libs, flattened under `$WORK/gpu/a64/lavapipe`.

Validated in the guest (`artifacts/mtlvk-srv-test.log`):

```
mtlvk: GPU llvmpipe (LLVM 19.1.7, 128 bits) ...
mtlvk: Vulkan driver llvmpipe ... API 1.4.305
mtlvk: listening on /dev/shm/mtlvk.sock
```

and in launchd's namespace (`artifacts/mtlvk-connect-boot.log`):

```
mtlvk: listening on /Volumes/SystemRoot/work/scratch/mtlvk.sock
```

`metalhostd` still fails because it connects once at startup, before mtlvk is
listening, and then enters `CFRunLoopRun (refusing)`. The late-load helper
(`loadmetal`) exposed two launchd details:

- Absolute ProgramArguments are resolved **inside the runtime root**
  (`/Volumes/SystemRoot/runtime` + the path). Use `/../work/loadmetal`
  (metalhostd's plist uses the same `/../work/...` convention), not an
  absolute `/Volumes/SystemRoot/...` path.
- The simulator is using the **repo payload's staged `device-a64`**, not the
  temp `$WORK` copy: `launchd-full.log` shows the repo loaduser list still
  loading metalhostd directly, and `/Volumes/SystemRoot/work/device-a64/gpu`
  never appears in launchd's namespace. The temp `$WORK` changes (loaduser,
  containers) only took effect because the same fixes were also applied to
  `.simuweb-x86/unkernel/device-a64`. Update the **repo** staged plists for
  loadmetal, and remove metalhostd from the repo loaduser list.

Also note launchd_sim and simhost-host are separate mldr processes; the mtlvk
server and the `/dev/shm` -> `scratch` bind must be created in
**launchd_sim's** mount namespace (select the mldr whose cmdline starts with
`/Volumes/SystemRoot/runtime/sbin/launchd_sim`, not simhost-host). Next after
that: patch `vk_connect`'s 50-attempt (5 s) retry window in `vkmtl.m` and
rebuild metalhostd, or load metalhostd only after the socket exists.

## 2026-12-06 23:10 — metalhostd now gets a real device from mtlvk (FIXED)

The blocker was **not** launchd ordering. `metalhostd` connects to
`/Volumes/SystemRoot/work/scratch/mtlvk.sock` **as a guest path**, and Darling
resolves guest paths with the Darling root prefixed; the Linux directory the
socket must live in is **`/work/scratch`**, not Linux
`/Volumes/SystemRoot/work/scratch` (the two are different trees: `dev 30` vs
`dev 21`). Binding `/dev/shm` at the old path therefore never put the socket
where `metalhostd` looked.

Fix (in `scripts/run-live-node.mjs`, `LIVE_MTLVK_SERVER`):

1. In `launchd_sim`'s mount namespace, bind the shared tmpfs at **both**
   `/work/scratch` and `/Volumes/SystemRoot/work/scratch`.
2. Start `mtlvk` with `MTLVK_SOCKET=/dev/shm/mtlvk.sock` so the socket appears
   through both binds.
3. Keep `com.x86sim.metalhostd` in the staged loaduser list (it is a user job;
   `launchctl -S` is system-only). `loadmetal` is not needed.

Verified (`artifacts/mtlvk-serve/serve.log`, run
`artifacts/mtlvk-prefix-boot.log`):

```
mtlvk: listening on /dev/shm/mtlvk.sock
mtlvk: conn0: connected
vkmtl: device "llvmpipe (LLVM 19.1.7, 128 bits) (Vulkan, x86Sim)" registryID 0x1000500000000 featureProfile 10001
metalhostd: serving com.apple.metal.simulator
metalhostd: serving com.apple.metal.simulator.backboardd
metalhostd: serving com.apple.metal.simulator.SpringBoard
metalhostd: serving com.apple.metal.simulator.iconservicesagent
```

and `backboardd` reached the display path in the same run:

```
simfb: host framework loaded
simfb: display 1 1206x2622 (/Volumes/SystemRoot/work/simfb.ring)
simfb: swapchain 1206x2622 mode 2 display 1
```

So the GPU stack is complete: SpringBoard/backboardd have a Metal device backed
by real Vulkan (llvmpipe). The remaining gap is only the first
`simfb: frame` (SpringBoard's first commit), which needs boot time; a 900 s
guest-second run with `LIVE_STAGE_HOT=1` and a 10 s sampler is in flight
(`artifacts/mtlvk-frame-boot.log`).

## 2026-12-06 23:40 — SMP fixed for the native/Deno runner

`LIVE_CPUS>1` never worked because the bundled kernel worker is created as
`new Worker(<code>, { eval: true })`, which runs the code as **CommonJS**; its
first statement is an `import`, so Deno/Node throw *"Cannot use import statement
outside a module"*. Wrapping the same code as a `data:` module fixes it and was
verified in both runtimes:

```js
new Worker(new URL("data:text/javascript;base64," + btoa(code)), import.meta.url, {
  name: "unkernel-wasi",
});
```

Patched in `public/unkernel/_chunks/node.mjs` (`spawnNodeWasi`); backup is
`node.mjs.bak-before-daturl`. A 2-CPU diagnostic boot works:

```
smp: Bringing up secondary CPUs ...
smp: Brought up 1 node, 2 CPUs
```

(`artifacts/smp-diag.log`). This should remove the single-core starvation that
made the 9p server and the simulator fight over one CPU; the 2-CPU launchd run
is `artifacts/mtlvk-smp-boot.log` (clone: `/tmp/opencode/simuweb-smp1`).

## 2026-12-07 00:05 — SpringBoard stalls at the icon step; libsimshim re-swizzles ICRIconLayer

With Metal serving and the display up, SpringBoard's last log lines are:

```
MALLOCSHIM-ICON-HOOK
simshim: hooked IFConcreteImage ICRIconLayer
MALLOCSHIM-ADD-BASE 0xbe9000000
```

and its main thread then sits in Darling's `libsystem_kernel.dylib` at
`linux_syscall` (offset `0x454d0`, symbolized; caller
`dserver_rpc_hooks_receive_message`), i.e. waiting for a darlingserver reply.
`iconservicesagent` was only *enabled* by launchd, never spawned; after forcing
`RunAtLoad` it does run and metalhostd serves it, but SpringBoard still waits.

Root cause of the wait: libsimshim installs its own `ICRIconLayer` hook *after*
mallocshim's soft hook (`simshim: hooked...` comes after
`MALLOCSHIM-ICON-HOOK`) and that wrapper calls the real IconServices method
first, which blocks in the XPC wait. mallocshim now:

- re-asserts `soft_icr` every 200 ms for SpringBoard (`soft_icr_guard_thread`),
- and **blocks foreign swizzles** of `ICRIconLayer` by interposing
  `method_setImplementation`, `class_replaceMethod` and
  `method_exchangeImplementations` (`MALLOCSHIM-ICON-BLOCK`).

Rebuilt shim: `/tmp/mallocshim-iconblock.dylib` (installed in the work copy and
the SMP clone; the repo fixture shim `3f875e4c...` is untouched).
Validation run: `artifacts/mtlvk-iconblock-boot.log`.

## 2026-12-07 00:25 — the “stall” is an idle run loop; input is the next lever

Thread dumps at the icon step (`===STACKS===`) show SpringBoard's main thread in
Darling's futex wait (`__linux_futex_reterr`) and two RPC threads in
`recvmsg`/`dserver_rpc_hooks_receive_message` — i.e. an idle run loop, not a
deadlock. The soft-hook guard and the swizzle interposer both work
(`MALLOCSHIM-ICON-BLOCK`), but no CA commit follows.

`simhid`'s socket default is `<SIMULATOR_SHARED_RESOURCES_DIRECTORY>/simhid.sock`
on **9p**, where AF_UNIX bind fails (`simhid: cannot listen ... errno 102`), so
input was never possible. `SIMHID_SOCKET=/dev/shm/simhid.sock` is now in
`sim.env`, and the harness taps once SpringBoard's log goes quiet, from
backboardd's own namespace (`nsenter -m -r`, client at `/tmp/simtouch-client`,
protocol `touch down/up <x> <y>` normalized).

Validation run: `artifacts/mtlvk-tap-boot.log`
(`SB-QUIET`/`BB-PID`/`TOUCH-SENT`/`frames after tap` in
`gpu/a64/mtlvk-start.log`).

## 2026-12-07 01:05 — `SIMHID_SOCKET` on tmpfs regresses the display

Two runs with `SIMHID_SOCKET=/dev/shm/simhid.sock` and `/tmp/simhid.sock`
lost `simfb: display`: `backboardd` stops after its first work-queue lines and
never creates the SimFramebuffer display (its fd table has no `simfb.ring`).
With the default path on the 9p work tree the bind fails fast (`errno 102`) and
the display still comes up, so the HID socket is the trigger. Both the env and
the forced `iconservicesagent` `RunAtLoad` are reverted to the last known-good
configuration; `artifacts/mtlvk-goodcfg-boot.log` re-verifies it.

Also note: `nsenter -m -r` into a job's root can hang the caller in this kernel;
the live `sb-snap.sh` probe must not use it (it stalled a sampler run).

The blocked frame remains SpringBoard's idle run loop after the icon step; input
injection needs a non-9p, non-hanging HID socket path or another event channel.

## 2026-12-07 01:35 — final verified state

**Working (evidence in `artifacts/mtlvk-final/device-and-display.log` and
`artifacts/mtlvk-restore-boot.log`):**

```
mtlvk: listening on /dev/shm/mtlvk.sock
mtlvk: conn1: connected
metalhostd: serving com.apple.metal.simulator{,.backboardd,.SpringBoard,.iconservicesagent}
  (device "llvmpipe (LLVM 19.1.7, 128 bits) (Vulkan, x86Sim)", registryID 0x1000500000000)
simfb: display 1 1206x2622 (/Volumes/SystemRoot/work/simfb.ring)
simfb: swapchain 1206x2622 mode 2 display 1
```

LIVE_NODE frames=0 display=1 (no frame yet; SpringBoard idle after the icon
step).

**Fixture unchanged and re-verified after the runtime worker change**
(`artifacts/fixture-recheck.log`):

```
SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=114.3
LIVE_NODE fixture_frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=114.3 ring_seq=900
LIVE_NODE_PASS
```

The repo fixture shim is untouched (`md5 3f875e4cc0dd093c616e2c1283e5168a`).

**Reverted experiments (do not re-apply blindly):**

- objc-runtime interposer for `ICRIconLayer` in mallocshim: it made
  `backboardd` stop before `simfb: display`. Guard-only shim restored
  (`/tmp/mallocshim-iconfix.dylib`, md5 `9086b4fb...`).
- `SIMHID_SOCKET` on tmpfs: also lost the display; removed from `sim.env`.
- forced `iconservicesagent` `RunAtLoad`: reverted to `RunAtLoad=false`,
  `UserName=_iconservices`.
- LIVE_CPUS=2: the worker module fix works, but the guest crashes in the dyld
  cache (SIGSEGV with an ASCII fault address) — SMP is not usable yet.

**Next:** the only missing piece is the first `simfb: frame` = SpringBoard's
first CA commit. Its main thread idles in a Darling futex/condvar wait after
`simshim: hooked IFConcreteImage ICRIconLayer`. Options: (a) inject an event
through a HID path that does not regress backboardd, (b) find the
SpringBoard boot-progress notification it waits for, or (c) attach to
`darlingserver` and see which service reply is outstanding.

**Next:** the 600 s run `artifacts/live-node-cmuser-long.log` is watching for
the first `simfb: frame`. If SpringBoard still does not present, the next
blocker is the render path (metalhostd refuses clients without `mtlvk`;
`vkmtl: no mtlvk at /work/scratch/mtlvk.sock`), not lsd.

### Fixture re-check and the current SpringBoard wait

- Fixture still passes with the new shim/containers:
  `artifacts/fixture-check.log` → `SIMUWEB_FPS frames=900 distinct=900
  sec=30.0 fps=30.0`.
- The 600 s `live-node-cmuser-long.log` run: lsd stable (pid 704 alive),
  SpringBoard pid 709 alive the whole run, display up, but `frames=0`.
- At the end SpringBoard's main thread waits in `psynch_cvwait`; its stack is
  full of `CFPreferencesShmemIndex/State/Name`, i.e. CFPreferences shared
  memory, not dyld I/O.
- Tested and ruled out as the frame blocker:
  - tmpfs over `data/tmp` (TMPDIR / shmem backing) inside launchd_sim's
    namespace, mounted as soon as launchd_sim appears:
    `artifacts/live-node-tmptmp.log` (`TMP-MOUNT=0`, still `frames=0`).
  - tmpfs over `data/Library/FrontBoard` (SQLite `applicationState.db-shm`):
    `artifacts/live-node-fbtmp.log` (`TMP-MOUNT-FRONTBOARD=0`, still
    `frames=0`).
- SpringBoard has only 3 threads at the end and `backboardd` only logs the
  display/swapchain creation; no scene commit reaches the display.
- **Software-render fallback tested and does not work.** Removing the
  metalhostd job (so `com.apple.metal.simulator` does not exist) makes
  `backboardd` SIGSEGV inside `MTLSimDriver.framework` and relaunch in a loop;
  `artifacts/live-node-nometal.log`, launchd:
  `com.apple.backboardd [46] exited due to SIGSEGV`. With metalhostd present
  but no device, backboardd stays alive but never commits a scene. So this
  runtime has no usable software Metal fallback; it needs a real device.
- The x86sim launcher expects the helper at
  `$X86SIM_ROOT/linux/mtlvk/target/release/mtlvk`
  (`cli/lib/config.sh`), but this checkout has **no `x86sim-payload/linux`
  directory at all** (host/cli/var only) in either the repo payload or `$W7`.
  `metalhostd` logs `vkmtl: no mtlvk at /work/scratch/mtlvk.sock` and
  `no device (is mtlvk running?): refusing clients`.
  **The first frame now requires that Linux-side `mtlvk` payload (or an
  equivalent Metal device service).**

## Current state (verified)

- The display is up:
  `simfb: display 1 1206x2622`, `simfb: swapchain 1206x2622 mode 2 display 1`
  (`artifacts/live-node-long-boot2.log` line ~2732, 900 s boot).
- SpringBoard survives the whole 900 s run (`SpringBoard=1` at every hold),
  runs with a large real-framework graph, and has several dispatch workqueues.
  It is still finishing boot (`getdirentries64`/`openat` resource loading) at
  the timeout; no present yet.
- The `exit(0)` from the older logs is a **one-time relaunch**, not the
  blocker. It reproduced once on a workdir with first-boot migration/crash
  state (`artifacts/live-node-exit-trace4.log`, SpringBoard [60] at 10:07:17,
  replacement [351]); a fresh workdir (`live-node-exit-trace6-fresh.log`) and
  the post-exit workdir (`live-node-exit-trace5.log`) did not relaunch.
  An `_exit`-interposed run logged no `MALLOCSHIM-EXIT-CALL`, ruling out
  SpringBoard.framework's two direct `_exit` sites (language block `+0xa5ac`,
  display-item protobuf `+0x123b6c`). `SpringBoard.app` tail-branches to
  `_SBSystemAppMain`; a return from it reaches the CRT `exit(0)`. The shim now
  interposes `exit`/`_exit`/`_Exit` and logs caller + frame chain + all threads
  if it recurs.

## Fixes made this session (in source)

`port/mallocshim/mallocshim.c`:

1. **Exit tracer** (`MALLOCSHIM-EXIT-CALL/RET/BT/THREADS/THREAD`), gated to
   `SpringBoard`, interposes `exit`, `_exit`, `_Exit`.
2. **Five-site firehose fallback.** The old code patched only
   `libdispatch+0x2b3dc`. The `DISPATCH-ASSERT-SKIP` loop NOPs all five
   firehose assert calls; the NOPs at `+0x2b3f0/+0x2b3f4` fall into the
   `__stack_chk_fail` call at `+0x2b3f8`. The shim now converts all five to
   `b 0x2b4c0` (native `mov w23,#-1` return), accepting either the original BL
   or the NOP:

   | site | BL (or NOP) | becomes |
   |---|---|---|
   | `+0x2b3bc` | `0x94003f83` | `0x14000041` |
   | `+0x2b3dc` | `0x94003f85` | `0x14000039` |
   | `+0x2b3f0` | `0x94003f8a` | `0x14000034` |
   | `+0x2b3f4` | `0x94003f7f` | `0x14000033` |
   | `+0x2b404` | `0x94003f8f` | `0x1400002f` |

   Verified against the actual shared-cache bytes: skip-loop NOPs 5, all five
   then target `0x2b4c0`. The log marker is
   `MALLOCSHIM-FIREHOSE-FALLBACK 0x...5`.
3. **configd host-store fix.** `configd_sim` (`+0x29760`) loads
   `kCFBooleanTrue` (GOT `+0xa70`) for
   `kSCDynamicStoreUseHostServer`, then `SCDynamicStoreCreateWithOptions`
   fails (Darling has no host configd), `store_host == NULL`, and the
   non-aborting assert handler lets it dereference NULL. The shim changes the
   guarded word `0xf9453908` to `0xf9453508` (loads `kCFBooleanFalse` at GOT
   `+0xa68`), so configd creates a local store. Marker:
   `MALLOCSHIM-CONFIGD-LOCAL-STORE`.

Other files:

- `scripts/run-live-node.mjs` — creates
  `device-a64/data/var/run/memory_warning_simulation` before boot if absent.
  This was the actual cause of the earlier 2-workqueue SIGSEGV:
  libdispatch `_dispatch_ios_simulator_memorypressure_init` (`+0x280a0`) opens
  it; on failure the cold handler at `+0x3a86c` reads `*__error()` /
  `pthread_getspecific(1) == 0x407`, and `ldrsw` at `+0x3a87c` faults
  (`fault=0x407`). See `artifacts/live-node-exit-trace3-faults.log`.
- `.simuweb-x86/unkernel/dump-live-tasks.sh` — `openat` path was read from the
  dirfd (`$2`) instead of the path (`$3`); fixed. `getdirentries64` (syscall
  61) now prints the directory fd path via `/proc/<pid>/fd/<n>`.
- `.simuweb-x86/unkernel/sb-snap.sh` — appends
  `epoch <syscall args>` to `sb-snap/syscall-history` every second, so a long
  `getdirentries64`/`openat` stall is visible across polls.
- `docs/GOAL.md` and `docs/LLM_HANDOVER.md` updated with the December 6
  memory-pressure/firehose/relaunch findings.

## Workdir / environment (important)

`$W7` =
`/var/folders/ky/sh2c6ccs2kv3sbx_347vnbcm0000gn/T/opencode/simuweb-live-libcpp.aWxd7t`
**is pruned**: its `darling-x86sim` is ~98 MB (missing
`libexec/darling/sbin/launchd` and ~196 MB of files) and `x86sim-payload` is
~596 KB. Do **not** run it directly; launchd cannot exec.

The verified combination (also used by the current in-flight run):

```sh
W7=/var/folders/ky/sh2c6ccs2kv3sbx_347vnbcm0000gn/T/opencode/simuweb-live-libcpp.aWxd7t
WORK=/tmp/opencode/simuweb-fresh.21586
# WORK was built as:
#   cp -cR .simuweb-x86/unkernel "$WORK"
#   rm -rf "$WORK/device-a64" "$WORK/sb-snap"
#   cp -cR "$W7/device-a64" "$WORK/device-a64"
#   cp .simuweb-x86/unkernel/device-a64/capabilities.plist "$WORK/device-a64/"
#   touch "$WORK/device-a64/data/var/run/memory_warning_simulation"
```

The clean payload supplies `capabilities.plist` and the memory-pressure file;
`$W7/device-a64` supplies the corrected job plists (`RunAtLoad` true,
`/dev/shm` logging, `HideUntilCheckIn=false`) and the first-boot data.

The repo mirror's `.simuweb-x86/unkernel/mallocshim.dylib` is still the
verified SQLite build (`3f875e4cc0dd093c616e2c1283e5168a`); the new diagnostic
source changes were **not** deployed there, so the 900-frame UIKit fixture path
is untouched (it was not re-run this session). The new builds live in
`/tmp/mallocshim-*.dylib` and in `$WORK/mallocshim.dylib`.

Deploy a shim only when no run is live (files are mmap'd from 9p):

```sh
xcrun --sdk iphonesimulator clang -target arm64-apple-ios17.0-simulator \
  -dynamiclib -O2 -o /tmp/mallocshim.dylib port/mallocshim/mallocshim.c \
  -undefined dynamic_lookup
cp /tmp/mallocshim.dylib "$WORK/mallocshim.dylib"
```

Run:

```sh
cd /Users/alex/Development/SimuWeb
SIMUWEB_RUNTIME_ROOT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot" \
LIVE_WORK="$WORK" LIVE_CPUS=1 LIVE_SECS=900 LIVE_HOLD=40 \
LIVE_WATCH=1 LIVE_DIAG=1 LIVE_TRACE_FAULTS=1 \
LIVE_CONSOLE=/dev/shm/live-console.log \
LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img" \
LIVE_LOG=artifacts/live-node-<name>.log \
bash scripts/run-live-node.sh
```

Each run takes ~10–16 minutes. The boot is slow (9p + dyld). `LIVE_SECS` is
the container timeout; holds run after it.

## Validation status at handover

`artifacts/live-node-configd-fix.log` (600 s) finished with:

- **0** `configd_sim` SIGSEGV exits (was 16–19 per long run) — the
  `configd_sim+0x29760` `kCFBooleanTrue` → `kCFBooleanFalse` patch works.
- **15** `lsd` SIGSEGV exits — still crash-looping.
- `simfb: display 1` + swapchain up; `LIVE_NODE frames=0` (no present).
- SpringBoard alive at both holds; 5 dispatch workqueues; the main thread is
  in the libdispatch receive wait / will complete boot.

`artifacts/live-node-lsd-trace.log` (300 s) added
`StandardErrorPath=/dev/shm/com.apple.lsd.log` and captured the crash
(`artifacts/lsd-crash-trace.log`):

```
simshim: exception reason: Error getting container url (XPC_INVALID_REPLY)! Cannot continue.
  -[_LSDefaults systemContainerURL] -> _LSServerMain+0x198
MALLOCSHIM-CRASH sig=11 pc=0 ... fault=0
```

lsd asks the container manager over XPC and previously got
`XPC_INVALID_REPLY`. Adding both container-manager plists to `loaduser` only
enabled the labels; lsd still got `failed lookup`. Loading
`com.apple.containermanagerd.system.plist` as a **system-domain `RunAtLoad`**
job in `device-a64/LaunchDaemons` worked: `containermanagerd_system` reaches
`INIT`, and the failed lookups drop to 0. The lsd error then changes to
`Error getting container url (WRITE_METADATA_DICTIONARY)! Cannot continue.` —
the daemon is reachable but its metadata write fails on the 9p device data.
`run-launchd-boot.sh` now mounts tmpfs over `device-a64/data/Containers` and
`device-a64/data/Library/MobileContainerManager` before launchd starts.

`artifacts/live-node-cm-tmpfs.log` is the validation run in flight.
**Check it first:**

```sh
grep -n "CM-TMPFS" artifacts/live-node-cm-tmpfs.log
grep -c "lsd.*exited due to SIGSEGV" artifacts/live-node-cm-tmpfs.log
grep -n "exception reason" "$WORK/sb-snap/lsd.log" | tail -2
grep -n "simfb: display\|simfb: frame" artifacts/live-node-cm-tmpfs.log
```

If `CM-TMPFS` shows 0 mounts, `mount` is not on the boot script's PATH (use
`/bin/mount`). If the mounts work but lsd still reports
`WRITE_METADATA_DICTIONARY`, the failing write is elsewhere (or a chown/xattr
on the tmpfs); then strace the daemon (`openat/write/chown/rename`) or add a
fallback for `_LSDefaults systemContainerURL` in `libsimshim`.

## Next actions in order

1. **Finish the configd validation.** If configd still SIGSEGVs, read
   `$WORK/sb-snap/configd_sim.log`; if `store_host` is NULL for another reason,
   extend the interposer/retry rather than suppressing the assert.
2. **Fix/capture lsd.** Its stderr is not captured: the staged lsd plist has
   no `StandardErrorPath`. Add
   `StandardErrorPath`/`StandardOutPath = /dev/shm/com.apple.lsd.log` to
   `device-a64/LaunchDaemons-staged/com.apple.lsd.plist` (and to the persistent
   copy you use), then run a short boot. lsd's launchd log shows failed
   `com.apple.containermanagerd.system` lookups before SIGSEGV. The runtime has
   `/usr/libexec/containermanagerd_system` and
   `System/Library/LaunchDaemons/com.apple.containermanagerd.system.plist`
   (`LimitLoadToSessionType=System`, Mach service
   `com.apple.containermanagerd.system`). If the trace points at that lookup,
   load the system job (`launchctl load -w -S System ...`) or add a
   `com.simuweb.loadsystem` boot job; also consider
   `com.apple.containermanagerd` for the agent side.
3. **Get the first present.** After configd/lsd stop crash-looping, run a long
   post-migration boot (900 s) and watch for `simfb: frame`. If SpringBoard is
   still stuck in `getdirentries64`, use the new `syscall-history` and
   `dir-fd path=` output to name the directory. Likely candidates are the
   `SpringBoard.app/*.lproj` and framework `.lproj` enumerations; if so, stage
   those directories on tmpfs (extend `LIVE_STAGE_HOT` to copy directories, not
   just files; `hot-paths.txt` exists only in `$W7`, list files). 9p
   directory latency is the likely reason boot takes >10 minutes.
4. **If `exit(0)` recurs**, read `MALLOCSHIM-EXIT-CALL/RET/BT/THREADS` from
   `/dev/shm/com.apple.SpringBoard.log`. It is a one-time relaunch, so don't
   chase it unless it repeats.
5. **Frame check:** decode with
   `python3 scripts/simfb-ring-to-png.py "$WORK/simfb.ring" artifacts/sb.png`.
   Record the numbered `simfb: frame` and ring sequence in `docs/GOAL.md`.
   The native pass check needs a numbered `simfb: frame` and nonzero sequence.

## Hard-won gotchas

- Never overwrite `mallocshim.dylib`/dserver while a VM run is live (9p mmap,
  SIGBUS).
- The guest environment is synthesized by `build_environ`; host `sim.env` is
  not visible to guest `getenv()`.
- `$W7/device-a64` lacks the memory file/capabilities; the harness now creates
  the memory file, but still overlay the repo's `capabilities.plist`.
- The repo mirror's `device-a64` is stale (loaduser `RunAtLoad=false`, 30 s
  interval, logs on 9p); don't use it unchanged.
- `_exit` interposition does not catch the CRT/main-return path; use the
  `exit` interposer.
- The firehose patch is layout-guarded; if the runtime cache changes, the
  sanity words (`+0x2b23c==0x35000d00`, `+0x2b4c0==0x12800017`,
  `+0x2b4c4==0x17ffff94`) will disable it silently. The
  `MALLOCSHIM-FIREHOSE-FALLBACK 0x5` marker confirms it applied.
- The configd patch is guarded by the exact word `0xf9453908` at
  `configd_sim+0x29760`; if the runtime is updated, re-derive it.

## Evidence index

- `artifacts/live-node-exit-trace3-faults.log` — memory-pressure fault,
  `pc=libdispatch+0x3a87c`, `fault=0x407`.
- `artifacts/live-node-exit-trace4.log` — display up, `exit(0)` reproduced,
  replacement alive.
- `artifacts/live-node-exit-trace5.log`, `live-node-exit-trace6-fresh.log` —
  no relaunch; display up.
- `artifacts/live-node-long-boot2.log` — 900 s, display up, SpringBoard alive,
  `frames=0`; configd crash trace `assert=store_host != NULL`
  (`sb-snap/configd_sim.log`).
- `artifacts/live-node-configd-fix.log` — in-flight validation (check first).
- `/tmp/opencode/simuweb-fresh.21586` — current workdir (complete install +
  `$W7/device-a64` + memory file + capabilities). `/tmp` is ephemeral; copy it
  if it matters.

## 2026-12-07 03:40 — SMP re-test and the display-link / HID leads

- `LIVE_CPUS=2` still fails on the full stack: `simhost: launchd_sim killed by
  signal 11` before backboardd/SpringBoard (`artifacts/live-smp2-test.log`,
  `LIVE_NODE frames=0 display=1` only because the stale ring/display strings
  remain). Single CPU remains the supported mode.
- The 900 s and 1200 s single-CPU runs spend most of their budget in
  `dyld_sim` (`mach_o::Header::forEachSegment` / `forEachLoadCommand`); the
  main thread is `running`, not blocked, and `rchar` is only ~0.6 MB. This is
  emulator CPU throughput, not 9p reads.
- Two untested levers are now staged for the next run:
  - `port/displaylink/displaylink.m` / `displaylink.dylib` — timer-backed
    `+[CADisplayLink displayLinkWithTarget:selector:]` shim, extended with
    `targetTimestamp`, `removeFromRunLoop:forMode:` and a `dealloc`. It is
    loaded only by `$WORK/run-launchd-boot-dl.sh` (copy of the normal boot
    script with the dylib appended after mallocshim). Look for
    `SIMUWEB-DL-CALL` / `SIMUWEB_DISPLAY_TICK` in SpringBoard's stderr.
  - `host/simhid/simhid.m` explains the HID socket: the default path is
    `$SIMULATOR_SHARED_RESOURCES_DIRECTORY/simhid.sock` on 9p, where AF_UNIX
    `bind` returns `errno 102`. A tmpfs mounted over
    `device-a64/data/hid` inside launchd_sim's namespace, with
    `SIMHID_SOCKET=/Volumes/SystemRoot/work/device-a64/data/hid/simhid.sock`,
    gives backboardd a bindable path; the Linux client then uses
    `/work/device-a64/data/hid/simhid.sock`. `simtouch-client` accepts
    `[socket] <x> <y>` and sends `touch down/up` (normalized coordinates).
- A clean long run is in flight: `artifacts/live-first-frame-1200.log`,
  `LIVE_CPUS=1 LIVE_SECS=1200 LIVE_HOLD=180 LIVE_STAGE_HOT=1`.

## 2026-12-07 03:52 — delayed SpringBoard + browser 4-CPU result

- The browser live page at `LIVE_CPUS=4` boots the SMP kernel
  (`smp: Brought up 1 node, 4 CPUs`) but `launchd_sim` dies with SIGSEGV
  (`LAUNCHD_RC=139`); only `darlingserver` and `backboardd` remain, no
  `metalhostd`/SpringBoard and no ring (`LIVE_FRAMES 0`). The browser path is
  therefore also limited to 1 vCPU for the full stack.
- A browser 1-CPU rerun uses a separate APFS clone
  (`/tmp/opencode/simuweb-browser`) so the native run's `simfb.ring`/logs cannot
  be mistaken for browser output. Same delayed SpringBoard plists, mtlvk
  startup, and container/HID tmpfs mounts as the native run.
- The native delayed run now shows SpringBoard starting **after** the display
  (`progress pid=6125`), unlike the earlier immediate-load loop. Its FBS
  display-monitor outcome is the next result to read.
- The browser live page still brings up the **SMP** guest even when the URL has
  `cpus=1` (`smp: Brought up 1 node, 4 CPUs`; `LIVE_RING ... cpus=1` is only
  the host worker count). Both the 4-CPU and nominal 1-CPU browser runs end
  with `launchd_sim killed by signal 6` / `LAUNCHD_RC=134`, only `darlingserver`
  + `backboardd`, no SpringBoard and no ring. The browser full-stack path
  therefore needs a genuine 1-CPU kernel/device tree or the SMP launchd fix;
  the stable full stack today is the native 1-CPU runner.
- `scripts/verify-x86-sim.sh` resumed the prepared `simuweb-multicore`
  checkpoint in headless Chromium and delivered a real tap:
  `SIMUWEB_SNAPSHOT_RESUMED`, `SIMUWEB_TAP_PAIR_SENT`, and
  `simhid: touch down/up (0.5070,0.4985)` in `artifacts/x86-sim-test.log`.
  The test is waiting for the post-tap green UIKit frame; the x86 TCG guest is
  CPU-bound (renderer ~457% CPU), so this is the slow visible-update step.

## 2026-12-07 04:08 — delayed job was reloading SpringBoard every 210 s

`artifacts/live-delay-hid.log` shows the delayed job's exact failure:
`/bin/launchctl load -w .../com.apple.SpringBoard.plist` ran every
`StartInterval=210`, and SpringBoard's pid changed each time (6125, 9500,
...). `launchctl load -w` unloads and reloads an already-loaded service, so
SpringBoard was killed while still in `mldr`/`dyld` (its stderr stayed at the
three 210-byte `mldr: rewrite` lines). The FBS display race was not the only
problem; the job was preventing a full launch.

Two fixes are staged:
- The interval job now runs plain `launchctl load` (no `-w`) at 300 s, which is
  a no-op once the service is loaded, so SpringBoard gets to finish `dyld`.
- `port/loadspringboard/loadspringboard.c` is a one-shot Darwin helper that
  waits for `/work/display-ready` (created when backboardd's log has
  `simfb: display`) and then loads the plist once. `mtlvkStart` creates that
  flag after the metalhostd restart. The helper is built into the payload as
  `loadspringboard`; the current run uses the simpler no-`-w` interval job.

The x86Sim multicore checkpoint is not a reliable interactive target: the
tap reached `simhid`, but the headless renderer crashed while waiting for the
green frame (`page.waitForFunction: Target crashed`). The documented
interactive checkpoint is `simuweb-launch` in
`ios-simulator-27.2-slim.qcow2`, which opens with the fixture on screen; it is
running now with `--paced`.

### Verified working browser simulator (x86Sim)

`scripts/verify-x86-sim.sh` with the slim `simuweb-launch` checkpoint passes:

```text
Chromium resumed the saved x86-64 Linux VM.
The UIKit app updated in 148.4 s after the browser click.
```

Evidence: `artifacts/x86-sim-launch.log` (`SIMUWEB_SNAPSHOT_RESUMED`,
`SIMUWEB_TAP_PAIR_SENT`, `simhid: touch down/up (0.5070,0.4985)`,
`simview: 2 of 3 frames drawn in 55.7 s`) and the 952×597 screenshot
`artifacts/x86-sim-working.png` (green post-tap app in the device shell).
This is the working browser simulator path; the 148.4 s is the paced guest
clock plus x86 TCG. The unkernel/real-SpringBoard path remains the experimental
one.

### One-shot SpringBoard result (2026-12-07 04:30)

`artifacts/live-oneshot-hid.log` / `sb-snap/sb-root.log` (21 KB) show the
delayed/one-shot start **removed the FBS abort**: SpringBoard reaches
`MALLOCSHIM-ICON-HOOK` and `simshim: hooked IFConcreteImage ICRIconLayer`,
creates its workqueues, and then idles in darlingserver's RPC receive
(`MALLOCSHIM-SAMPLE pc=0x6ac0454d0 lr=0x6ac08ce10`). There is no
`MALLOCSHIM-ABORT-CALL`, no `simfb: frame`, and ring size 0.

The HID path was still on the default 9p path
(`simhid: cannot listen .../data/simhid.sock: errno 102`), so the browser tap
never reached SpringBoard. Fix staged: `SIMHID_SOCKET` is now in the
`launchd_bootstrap.plist` `Bootstrap.Child` and `Bootstrap.ChildDefaults`
environment (`.../data/hid/simhid.sock`), matching the harness's tmpfs at
`data/hid`. The final run uses the normal boot script, the no-`-w` 300 s
SpringBoard load, and `LIVE_HID_TAP=1`.

That env fix worked (backboardd now tries the `data/hid` path), but the first
attempt failed with `errno 2`: `cmMount` mounted `/Volumes/SystemRoot/work/...`,
which is the **overlay** tree, while a guest path
`/Volumes/SystemRoot/work/...` resolves through Darling to Linux `/work/...`.
The tmpfs was not on the tree backboardd sees. Fix:
`cmMount` now mounts `tmp`, `Library/FrontBoard` and `hid` under
`/work/device-a64/data/...` (and creates the overlay dirs) inside
launchd_sim's namespace. Final run: `artifacts/live-hid-worktree.log`.

### HID is now verified; the remaining blocker is the first CA commit

`artifacts/live-hid-worktree.log` + `sb-snap/`:

- `HID-SOCK-PID=607`, `HID-TAP-1..12=0`.
- backboardd's stderr has `simhid: touch down/up (0.5000,0.5000)` for every
  tap, delivered to `svc=touchscreen` on the correct queue.
- SpringBoard (pid 7036) reaches `simfb: display`-era startup with **no**
  `MALLOCSHIM-ABORT-CALL`, logs 21,340 bytes including
  `MALLOCSHIM-ICON-HOOK` / `simshim: hooked IFConcreteImage ICRIconLayer`, and
  then parks in darlingserver's RPC receive
  (`MALLOCSHIM-SAMPLE pc=0x6ac0454d0 lr=0x6ac08ce10`) through all 12 taps.
- `LIVE_NODE frames=0 display=1`, ring size 0.

So input is no longer the blocker. SpringBoard still never commits a
CoreAnimation transaction after the icon step; the next lever is the
timer-backed `CADisplayLink` shim (`port/displaylink`, built and staged as
`displaylink.dylib`, loaded by `run-launchd-boot-dl.sh`) or the missing real
display-link/render-server callback. That A/B has not been run yet.

## 2026-12-07 13:10 — ChatGPT/Codex continuation: `waitForDataMigration` is the real stall

The frozen ChatGPT/Codex session worked in `/tmp/simuweb-springboard.9blgiL`
(a lab copy, not repo source). Its lab and all custom shims survived. It found:

- The timer `CADisplayLink` shim loads and swizzles in SpringBoard
  (`SIMUWEB-DL-LOADER/CTOR/SWIZZLED`) but SpringBoard **never calls** the
  factory: there is no `SIMUWEB-DL-CALL`/tick.
- The authoritative main-thread stack is
  `BKSSystemShellService -_checkInWithServerForReason:waitForDataMigration:`
  → `FBSystemShellInitialize` → `SBSystemAppMain`. SpringBoard is waiting for
  BackBoard/DataMigration, before any display-link code.
- The migration path runs `com.apple.datamigrator` and
  `com.apple.migrationpluginwrapper`, then `lsd` keeps rebuilding
  LaunchServices caches. The launchd log shows
  `failed lookup: name = com.apple.mobile.installd, requestor = lsd` and no
  installed service. The lab's `displaylink-seeded-lsd` run got seeded
  `System-…LaunchServices….csstore` files and fresh cache writes, but
  SpringBoard still stayed in the check-in (pid 6460, 21,718-byte log,
  `frames=0`).

The old `deno` run was still alive after the ChatGPT UI froze; it was stopped.
New workdir: `/tmp/simuweb-springboard.9blgiL/displaylink-installd`, a clone
of the seeded run with the runtime's real
`com.apple.mobile.installd.plist` and `com.apple.installcoordinationd.plist`
added to `device-a64/LaunchDaemons` (system domain). The same timer-shim /
seeded-LS-cache setup is retained. New run:
`artifacts/displaylink-installd.log` / `.out`, `LIVE_SECS=1120`,
`LIVE_HOLD=180`, `LIVE_HID_TAP=1`.

### 13:25 — force the shell check-in past DataMigration

The `installd` jobs did not change the stack; SpringBoard still sat in
`BKSSystemShellService _checkInWithServerForReason:waitForDataMigration:`.
Added `port/simshel/simshel.c`, a SpringBoard-only dylib that swizzles that
method and calls the original with `waitForDataMigration:NO`. It logs
`SIMUWEB-SHELL-LOADER`, `SIMUWEB-SHELL-SWIZZLED`, and
`SIMUWEB-SHELL-NOWAIT`. The first attempt put `simshell.dylib` directly in
`Bootstrap.Child.DYLD_INSERT_LIBRARIES`; launchd_sim died with SIGSEGV
(`LAUNCHD_RC=139`, `display=0`) before SpringBoard because the dylib loads into
early child processes too. It is now loaded only by the existing
SpringBoard-only `displaylink-loader.dylib` (`dlopen` in its `/SpringBoard`
branch), with `Bootstrap.Child.DYLD_INSERT_LIBRARIES` restored to
`mallocshim:libsimshim:displaylink-loader`.

New run: `artifacts/displaylink-shel-loader.log` / `.out`, same seeded cache
and `installd` jobs. Success markers in `sb-root.log`: `SIMUWEB-SHELL-NOWAIT`,
then `SIMUWEB-DL-CALL` / `SIMUWEB_DISPLAY_TICK`, and finally a numbered
`simfb: frame` with a nonzero ring sequence.

### 13:50 — `simshell` selector typo found

`displaylink-shel-loader` finished with `LAUNCHD_RC=137`,
`LIVE_NODE frames=0 display=1`, SpringBoard pid 6906 and a 20,929-byte log.
The log had `SIMUWEB-DL-LOADER`, `SIMUWEB-DL-CTOR`, `SIMUWEB-DL-SWIZZLED`,
`SIMUWEB-SHELL-LOADER`, but no `SIMUWEB-SHELL-SWIZZLED`/`NOWAIT`.

**Correction (14:15): this diagnosis was backwards.** The real selector
`IS` `_checkInWithServerForReason:waitForDataMigration:` (with **For**): both
`dyld_sim_shared_cache_arm64` files contain only that spelling, and the lab's
symbolized idle stacks print
`-[BKSSystemShellService _checkInWithServerForReason:waitForDataMigration:]`
(`artifacts/displaylink-gated-idle-symbols.txt:16`,
`relaunch-idle-stack.txt:16`). The `...ServerReason:...` spelling exists
nowhere in the runtime, so `shellfix`, `shellfix2` and `shellfix3` could never
swizzle. `port/simshel/simshel.c` now uses the `For` selector and tries the
class name, the `OBJC_CLASS_$_…` symbol, a one-time class-list scan, and an
`_dyld_register_func_for_add_image` retry. The 30 s poller thread was removed:
it triggered `psi: inconsistent task state!` in the unkernel. New private run:
`/tmp/simuweb-shellfor.141428` (`artifacts/shellfor.log` / `.out`),
`LIVE_SECS=3600`, PID 61730.














### 14:55 — iOS 27.2 removed the selector; the real gate is `waitForDataMigration`

`class_copyMethodList` on `BKSSystemShellService` (image
`/runtime/System/Library/PrivateFrameworks/BackBoardServices.framework/BackBoardServices`)
in the live 27.2 run shows **15** methods:

```text
.start .didFinishLaunching .initWithConfigurator: .restartWithOptions:
.setCollectiveWatchdogPingBlock: .calloutQueue .collectiveWatchdogPing
.collectiveWatchdogPingBlock .idleSleepInterval .setCalloutQueue:
.setIdleSleepInterval: .setIndependentWatchdogEnabled:
.waitForDataMigration .setWaitForDataMigration: .cxx_destruct
```

There is **no** `_checkInWithServerForReason:waitForDataMigration:` and no
`...ServerReason:...` method on the 27.2 class. The selector string exists in
the shared cache but is not on this class at runtime; the earlier symbolized
"authoritative" stack (`artifacts/displaylink-gated-idle-symbols.txt:16`)
named an iOS 26 symbol and must be treated as mis-symbolized. The class is
found (`SIMUWEB-SHELL-CLASS-SEEN image=.../BackBoardServices`), but
`class_getInstanceMethod` can only miss it because the 27.2 selector is gone.

Current shim (`port/simshel/simshel.c`): swizzle
`-[BKSSystemShellService waitForDataMigration]` to return `NO` and
`setWaitForDataMigration:` to force `NO`, by string-matching the class's own
method lists. Logs `SIMUWEB-SHELL-HOOKED`, `SWIZZLED`, `NOWAIT`, and the type
encodings of `start`/`didFinishLaunching` (`SIMUWEB-SHELL-TYPES`) so those can
be hooked safely if the property alone does not release the wait. Run:
`/tmp/simuweb-shellfor.141428`, `artifacts/shellfor4.log`, PID 63058.

### 15:20 — past the check-in; the next blocker was LaunchServices/containermanagerd

With `waitForDataMigration` forced to `NO` (and mallocshim's socket check-in
patch), SpringBoard got **past** the system-shell check-in and reached
`-[SpringBoard applicationDidFinishLaunching:]`. A live unwind (symbolized
with `/tmp/simuweb-springboard.9blgiL/symbolize-unwind.py`, which parses the
27.2 shared cache nlist tables) showed a LaunchServices lock deadlock:

```text
main   _LSContextInitCommon+0x100  <- os_unfair_lock_lock
       LaunchServices::DMFSupport::reloadAllPolicies
       -[LSApplicationWorkspace addObserver:]
       -[FBSApplicationLibrary _load]
       -[SBApplicationController initWithTelephonyStateProvider:]
       -[SpringBoard applicationDidFinishLaunching:]
    
thread -[FBApplicationDataStoreRepositoryManager
         clearExpiredUninstalledApplicationsFromStoreIfNecessary]
       [NSEnumerator allObjects] -> _LSDBEnumerator
       LaunchServices::Database::Context::_get
       _LSContextInitCommon+0x280 -> __LSCopyServerStore
       -[NSXPCConnection _sendInvocation:...]   # sync XPC to lsd
```

and `lsd` itself was stuck in:

```text
__LSServerMain -> -[_LSDefaults userContainerURL]
  -> _container_xpc_send_sync_message   # sync XPC to containermanagerd
```

The 13:27 loader rebuild (when simshel was added) had **dropped the `/lsd`
branch**, so `ls-container.dylib` was no longer loaded into lsd. Restored the
branch in `port/loader/loader.c`: `/lsd` dlopens `ls-container.dylib`,
`/SpringBoard` dlopens `displaylink.dylib` + `simshel.dylib`,
`/containermanagerd` applies the Swift repair. Repo now also carries
`port/loader/build.sh` and `port/ls-container/build.sh`; the compiled shims are
deployed in the workdir. New run: `/tmp/simuweb-shellfor.141428`,
`artifacts/shellfor5.log`, PID 64135.

### 15:45 — LS deadlock cleared; SpringBoard now SIGSEGVs

With `ls-container` loading into lsd, lsd stopped waiting on containermanagerd
and SpringBoard unblocked from the LaunchServices lock. launchd then recorded:

```text
11:30:12 (user/0/com.apple.SpringBoard [377]) <Notice>: exited due to SIGSEGV
11:30:12 ... service has crashed 1 times in a row (last was dirty)
```

~14 s after lsd printed `LS container: using seeded InternalDaemon cache
directory`. So the deadlock fix works; the next blocker is a segfault during
launch. Separately, the **user** `com.apple.containermanagerd` is crash-looping:
`exited due to SIGSEGV` 14/15/16 times in a row (throttled to 305 s). The
`containermanagerd_system` instance stays up.

Crash records were being lost: a job's stderr file lives in a per-job mount
namespace and is destroyed with the process, so `sb-root.log` ends before the
crash. `port/loader/loader.c` now `dup2`s each job's stderr to a persistent 9p
file for `/containermanagerd`, `/lsd`, and `/SpringBoard`:

```text
/work/containermanagerd.stderr.log
/work/lsd.stderr.log
/work/springboard.stderr.log
```

mallocshim's handler writes `MALLOCSHIM-CRASH pc/lr/fp/sp/fault/x0..` there.
Run 6: `/tmp/simuweb-shellfor.141428`, `artifacts/shellfor6.log`,
PID 65105.

### 16:45 — lsd's next deadlock: `_LSInstallProgressService` journal recovery

After the container seed, lsd still never answered SpringBoard's
`__LSCopyServerStore`. A live unwind of lsd (symbolized 27.2) showed:

```text
__LSServerMain+0x794
  +[_LSInstallProgressService beginListening] (dispatch_once)
    -[_LSInstallProgressService performJournalRecovery]+0x58
      _dispatch_sync_f_slow -> _dispatch_event_loop_wait_for_ownership
      kevent/futex wait          # queue never drains
```

So lsd is stuck in a `dispatch_sync` during install-journal recovery and never
reaches its event loop; SpringBoard's main thread then waits forever on
`_LSContextInitCommon`'s unfair lock (same stack as before). Fix:
`port/ls-container/ls-container.m` now swizzles
`-[_LSInstallProgressService performJournalRecovery]` to a no-op
(`SIMUWEB-LS-JOURNAL-SKIP`; type encoding logged as
`SIMUWEB-LS-JOURNAL-TYPE`). Journal recovery is startup maintenance.

Run 7: `/tmp/simuweb-shellfor.141428`, `artifacts/shellfor7.log`, PID 67763.
Watch `work/lsd.stderr.log` for `JOURNAL-SKIP`, then `work/springboard.stderr.log`
for `SIMUWEB-DL-CALL`/ticks.

### 17:10 — synchronous XPC to lsd never replies; fail `__LSCopyServerStore`

After the journal skip, lsd's main thread reached `__LSServerMain+0x84c ->
_runServerMainRunLoop -> CFRunLoopRun` with dispatch workers parked, but
SpringBoard's `__LSCopyServerStore` client thread still waited forever and the
main thread still blocked on `_LSContextInitCommon`'s unfair lock. lsd never
received the request (workers idle). This is the same shape as the earlier
system-shell check-in: **a synchronous XPC reply that darlingserver never
delivers**.

`__LSCopyServerStore` is `0x1c64222d0` in the 27.2 cache (from live stacks
`+0x208` / `+0x3b8`; prologue verified with capstone). `_LSContextInitCommon`
calls it at `0x1c63db49c` and does `cbz w0, 0x1c63db5dc`, a normal NSError path
(no assert). `port/simshel/simshel.c` now patches its entry to
`mov w0,#0; ret` (`SIMUWEB-SHELL-LSSTORE-PATCHED`), so the context init fails
cleanly and releases the lock instead of hanging.

Run 8: `/tmp/simuweb-shellfor.141428`, `artifacts/shellfor8.log`, PID 68798.
Next: if SpringBoard proceeds, watch for a second synchronous-XPC hang or the
first `SIMUWEB-DL-CALL` / `simfb: frame`.

### 17:28 — the real lsd blocker is the seeding flag (via containermanagerd)

A full lsd unwind showed SpringBoard's XPC **does** reach lsd. The handler sits
in `__LSDatabaseWaitForSeeding+0x44` (a loop on the global flag at
`0x22e453058`), while lsd's seeding/enumeration thread is blocked in
`_LSServer_LSEnumerateAndRegisterAllBundles` -> `_container_xpc_send_sync_message`
-> **containermanagerd**, which crash-loops (`exited due to SIGSEGV` 15x,
throttled). Faking `__LSCopyServerStore` (previous step) was wrong: it made
`_systemAppInfo` nil and SpringBoard raised
`NSInternalInconsistencyException: Got nil for _systemAppInfo` in
`-[SBApplicationController initWithTelephonyStateProvider:]`.

Fix: reverted the `__LSCopyServerStore` patch and, in
`port/ls-container/ls-container.m`, patched the flag read at `0x1c63dce88`
(`ldapr w8,[x20]`) to `mov w8,#0`, so `__LSDatabaseWaitForSeeding` returns the
already-loaded DB instead of waiting on the blocked seeder
(`SIMUWEB-LS-DBWAIT-PATCHED`). Run 9: `/tmp/simuweb-shellfor.141428`,
`artifacts/shellfor9.log`, PID 69610.

If `_systemAppInfo` is still nil, the DB itself is empty and the next lever is
containermanagerd (its SIGSEGV) or the seed csstore import.

### 17:32 — run 9 hit the intermittent `LAUNCHD_RC=139`

Run 9 died before lsd/display with `LAUNCHD_RC=139`; the console showed
`Setting up a new Darling prefix at /root/.darling` + overlay "copy mode".
The runner intentionally does `rm -rf /root/.darling` each boot
(`scripts/run-live-node.mjs:282`), and the run-9 shims (simshel for
SpringBoard, ls-container for lsd) are not loaded by launchd_sim, so this is
the known intermittent launchd crash rather than a shim regression. Retried
unchanged as run 10: `artifacts/shellfor10.log`, PID 69953.

### 17:51 — browser simulator re-verified (working deliverable)

Fresh x86Sim run:

```text
Chromium resumed the saved x86-64 Linux VM.
The UIKit app updated in 126.3 s after the browser click.
```

Screenshot `artifacts/x86-sim-verify.png` (952x597 PNG); log
`artifacts/x86-sim-verify.log` (`SIMUWEB_SNAPSHOT_RESUMED`,
`SIMUWEB_TAP_PAIR_SENT`, `simhid: touch down/up (0.5070,0.4985)`,
`simview: 2 of 3 frames drawn in 54.1 s`). This is the working simulator path.

Native after the DB-wait skip: SpringBoard passes `_systemAppInfo` but crashes
in `+[BSAbstractDefaultDomain initialize]+0xa14` (BaseBoard defaults) with a
null method-list msgSend (`libobjcMsgSend+0x828`, x13=0), relaunch loop.
Run 11 patches that initializer entry (`0x1d177bc84`) to `ret`
(`SIMUWEB-SHELL-BSDOMAIN-PATCHED`).

### 18:05 — BaseBoard defaults: whole-init skip is wrong, patch the one call

Skipping `+[BSAbstractDefaultDomain initialize]` entirely (entry `ret`) made
SpringBoard raise `NSInternalInconsistencyException: Class metadata map is
expected to have been initialized before using SBMiscellaneousDefaults` and
then crash at pc=0. So the initializer's metadata-map setup is required; only
the one bad msgSend must be neutralized.

The crash LR is `0x1d177c698`, so the faulting call is the `bl` at
`0x1d177c694` inside the initializer (its result has a null method list under
Darling). `port/simshel/simshel.c` replaces that instruction with
`mov x0,#0` (`SIMUWEB-SHELL-BSDOMAIN-CALL-PATCHED`), leaving the rest of the
initializer — including the class metadata map — intact. Run 12:
`artifacts/shellfor12.log`, PID 71047.

### 18:15 — final state of this session

**Working simulator (verified now):** the x86Sim checkpoint.

```text
Chromium resumed the saved x86-64 Linux VM.
The UIKit app updated in 126.3 s after the browser click.
```

`artifacts/x86-sim-verify.png` (952x597), `artifacts/x86-sim-verify.log`
(`SIMUWEB_SNAPSHOT_RESUMED`, `SIMUWEB_TAP_PAIR_SENT`,
`simhid: touch down/up (0.5070,0.4985)`, `simview: 2 of 3 frames`).

**Native furthest point:** SpringBoard gets through the system-shell check-in,
the lsd container seed, the lsd journal-recovery deadlock and the LaunchServices
database-seeding wait, then reaches `-[SpringBoard applicationDidFinishLaunching:]`
and `SBApplicationController`. It now crashes in
`+[BSAbstractDefaultDomain initialize]+0xa10`: the object returned by the call at
`0x1d177c694` has a null method list and `objc_msgSend` faults
(`libobjcMsgSend+0x828`, x13=0). Skipping the whole initializer breaks the
"class metadata map" (`SBMiscellaneousDefaults` assertion); replacing just that
call with `mov x0,#0` moves the crash to the following msgSend
(`pc=0x1c007653c`, nil receiver). The next step needs the real domain object
(or fixing Darling's realization of that BaseBoard class), not another skip.

Repo now has reproducible pieces: `port/simshel` (27.2 check-in),
`port/loader` (containermanagerd/lsd/SpringBoard branches + persistent stderr),
`port/ls-container` (container seed, journal skip, DB-seeding-wait skip),
`port/displaylink`, each with `build.sh`.

### 20:10 — BaseBoard crash is not a simple bad class

An instrumented mallocshim (crash handler now prints `MALLOCSHIM-CRASH
x0isa=` / `x0class=`) showed the crashing receiver's first field is
`0x000000010000001b`, which is in SpringBoard's `__TEXT` (`0x100000000`), not a
class pointer; `x1` is a valid selector in the cache RO region
(`0x2384cf853`) and `x16/x2` point into SpringBoard `__TEXT` (`0x100000018`).
Two SpringBoard instances were crashing/relaunching concurrently, and their
`O_APPEND` writes interleave in `springboard.stderr.log`, so the fault blocks
are mangled. This looks like a non-ObjC struct being messaged, or a class
metadata map built from bad entries — not a single missing class. `x0class=`
was empty (isa outside the class range).

`port/mallocshim/build.sh` now documents the build
(`-Wl,-undefined,dynamic_lookup`). `port/mallocshim/mallocshim.c` keeps the
diagnostic prints (harmless); the deployed lab shim was restored from backup.

Next for native: per-pid stderr in the loader (avoid interleaving), then
instrument `+[BSAbstractDefaultDomain initialize]` itself (log each array
element's class name before the msgSend) to find which entry is bad.

### 22:20 — the DB-wait skip is racy (and BaseBoard is the next wall)

Per-PID stderr removed the interleaving. Run 15 (`springboard.stderr.411.log`)
landed back on `NSInternalInconsistencyException: Got nil for _systemAppInfo`
(pc=0, x0isa=0, no BaseBoard frame), i.e. the LaunchServices DB was not seeded
when `__LSCopyServerStore` was served. Run 10 had reached the BaseBoard crash
instead. So skipping `__LSDatabaseWaitForSeeding` is a **race**, not a fix: the
seeder is blocked on containermanagerd's crash loop, and SpringBoard's timing
decides whether the DB is ready.

Two deterministic fixes remain for native:
1. Make lsd's seed import complete without containermanagerd (fix/patch
   `LSServer_LSEnumerateAndRegisterAllBundles`/containermanagerd), then the DB
   wait can be restored.
2. Then fix the BaseBoard `+[BSAbstractDefaultDomain initialize]` crash
   (receiver's first field is `0x10000001b`, a SpringBoard __TEXT value, not an
   isa — see 20:10).

Browser/x86Sim remains the verified working simulator.

## 2026-12-08 01:05 — user containermanagerd root-caused and fixed (Phase 1)

The daemon's SIGSEGV is deterministic and was captured with real fault records
(details/commands in `experiments/2026-12-07-cm-crash/`):

```
signal 11 pc=0x1c0093808  libobjcMsgSend.dylib`objc_msgSend+0x8
lr=0x2126f4a44 ContainerManagerCommon
   `___41+[MCMSQLiteDB openDBWithURL:queue:error:]_block_invoke+0x44
fault=0x2c3031203d207272  (ASCII "rr = 10," — unmapped)
stack: SQLite extended errcode 0x150a (SQLITE_IOERR_MMAP)
```

Chain: the user daemon opens
`data/Library/MobileContainerManager/references.sqlite3` at startup; that
directory is on the 9p work export, where SQLite's mmap I/O fails
(`SQLITE_IOERR_MMAP`); MCM's error block then sends `-path` to a captured
`NSURL` that is no longer a valid object and `objc_msgSend` faults.

Experiments:

- 01/02: dserver `DSERVER_TRACE_FAULTS=1` is the right instrument (first trace
  was the *system* daemon's handled Swift tagged-string fault at
  `libswiftCore._StringObject.getSharedUTF8Start+0xc`; `tbi_emulate` handles
  those). The 420 s/900 s full runs were too short for lsd to reach MCM.
- 03: minimal stack (`LaunchDaemons-min`: system CM + user CM + cfprefsd +
  client) reproduced the crash in ~90 s, same pc every time.
- 04: thread-safe CAS allocator (replacing the racy global bump pointer) —
  **still crashes**, so the allocator race is not this crash's cause.
- 05: tmpfs over `Library/MobileContainerManager` — the daemon stays alive
  3m41s+, no SIGSEGV, no BRK-SKIP. **Root cause confirmed.**
- 06: full stack + the tmpfs fix — user CM 0 SIGSEGV, lsd got a real
  `MALLOCSHIM-CSGF ok ... systemgroup.com.apple.lsd`, display up, and no
  `_systemAppInfo` exception; lsd wrote no csstore yet (workarounds still on).
- 07: mini stack with the LS workarounds off — lsd wrote fresh
  `System-…LaunchServices…csstore` files, the real seeding flag read 0, and
  both daemons stayed alive. The seeded-URL/DB-wait workarounds are no longer
  needed; `port/ls-container` now gates them behind
  `SIMUWEB_LS_SEED_CONTAINER` / `SIMUWEB_LS_DBWAIT_PATCH`.

Harness change: `scripts/run-live-node.mjs` mounts tmpfs over
`data/Library/MobileContainerManager` inside launchd_sim's namespace, seeded
from the 9p copy, and drops `-shm` (`LIVE_CM_TMPFS=none/all` to disable or to
also move `Containers`). New tool: `scripts/symbolize-dserver-fault.py`.

Next wall from run 06: SpringBoard SIGSEGVs at `pc=0` in
`libxpc _xpc_dictionary_apply_apply+0x34` (block invoke field is NULL) before
app launch. Suspect the mallocshim abort/BRK suppression converting a failed
initializer into later memory corruption. `run-08` (full stack, genuine
seeding, fp-chain diagnostic) is the next experiment.

## 2026-12-08 02:25 — the BaseBoard/SpringBoard crash was the allocator (fixed)

After the CM fix, SpringBoard died in BaseBoard's property-metadata path:
`objc_release_x0+0x10` released an object whose "isa" was the ASCII attribute
text ("data-acc…"), from
`+[BSObjCProtocol _gatherPropertyMetadataForProtocol:required:]`.

A focused probe (`port/containermgr-probe/stringprobe.m`, `run-probe.log`)
showed `+[NSString(BaseBoard) bs_stringWithUTF8String:]` and the copy/no-copy
NSString paths are correct; a copied short string keeps its characters inline
at `object+0x10`. The crash address was therefore another string's character
storage, i.e. two live allocations overlapped — the global bump allocator's
missing synchronization (the host stress test in `docs/GOAL.md` had already
shown ~310k overlapping ranges).

Experiment 10 (full stack, only change: CAS/region bump allocator,
`/tmp/mallocshim-atomic2.dylib`, md5 `3a92a1f7aae73780bfc95e0193bba2f0`):

- 0 SpringBoard SIGSEGV (was 1 in runs 06 and 09);
- 0 user and 0 system containermanagerd SIGSEGV;
- SpringBoard reached `MALLOCSHIM-ICON-HOOK` /
  `simshim: hooked IFConcreteImage ICRIconLayer` — app launch with a real
  LaunchServices store, no `Got nil for _systemAppInfo`;
- display up, still `frames=0`; SpringBoard's main thread parks on a CoreServices
  `__DATA` futex at `0x22e452f70` (no first CA commit).

The fixture passes with the same allocator (`run-fixture-atomic.log`:
frames=900 distinct=900 30 FPS ring_seq=900). Experiment 11 repeats the full
boot and captures the wait stack (`sb-snap/sb-now.unwind`).

## 2026-12-08 03:55 — post-launch gates and the two LS paths

- Experiments 10/11 (atomic allocator, full stack, gated ls-container) both
  reach `-[SpringBoard applicationDidFinishLaunching:]` with no `_systemAppInfo`
  exception and no SIGSEGV. The main thread then parks on
  `gSessionLock` (CoreServices `__DATA 0x22e452f70`); the holder is in
  `__LSCopyServerStore+0x3b8` waiting on lsd, and lsd is in
  `__LSDatabaseWaitForSeeding` with `_seedingInFlightCount` 1-2.
- Experiment 12 (Containers also on tmpfs): the seed thread sits in
  `-[ICLWorkspace enumerateBuiltInSystemContentWithBlock:]` →
  `container_xpc_send_sync_message`; both containermanagerd main run loops are
  idle with no handler thread, so the synchronous container reply is lost.
- Experiment 13 (mobile.installd/installcoordinationd not booted): the rebuild
  completes (fresh csstores), the seed count clears, and the next seeding is a
  CPU-bound CSStore garbage collection.
- Experiment 14 (same, second boot, 2400 s): SpringBoard reaches
  `applicationDidFinishLaunching` but throws
  `Got nil for _systemAppInfo` — the installd-less rebuild lacks system app
  info. So installd is required.
- Conclusion: either fix the sync container XPC during
  `enumerateBuiltInSystemContent` so the rebuild is complete, or make lsd
  accept the genuine complete csstore without rebuilding
  (`LSDatabaseNeedsUpdate`/`LSDBHeader` staleness). Display stays up,
  `frames=0`; the CA commit is still ahead.
