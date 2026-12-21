# Local iOS 26.6.2 experiment

Target: iPhone12,1 (iPhone 11), t8030/A13, build 23G90. Native QEMU and the browser
have both rendered PreBoard's real **“Swipe up to upgrade”** screen. The browser
checkpoint was visually verified on November 10, 2026, with 4 GiB guest RAM, six A13
vCPUs, single-thread TCG, instruction-clock shift 2 and JIT threshold 64.

The [framebuffer](../artifacts/ios26-browser/run41-fast-native-helpers/first-visible-frame.png),
[browser screenshot](../artifacts/ios26-browser/run41-fast-native-helpers/browser-checkpoint.png),
logs and runtime hashes are saved under
`artifacts/ios26-browser/run41-fast-native-helpers/`.
The default `fast` profile reached this screen in **36 minutes 53 seconds**, down
from about 83 minutes for the earlier `cached` profile on the same Mac. The earlier
run was headless; the faster run used a visible browser. These are observed cold
boot times, not a controlled benchmark or a performance guarantee.

On November 11, the calibrated SPI touch build accepted a real browser drag from
the bottom edge and rendered **Enter Passcode**. The [before](../artifacts/ios26-browser/run48-touch-calibration/before-swipe.png)
and [after](../artifacts/ios26-browser/run48-touch-calibration/after-swipe-passcode.png)
captures, input trace and exact runtime hashes are under
`artifacts/ios26-browser/run48-touch-calibration/`. Its cold boot reached the prompt
in 37 minutes 38 seconds. The first swipe took roughly ten more minutes to draw
the passcode screen while UIKit loaded the keyboard. This verifies one-finger
input and the screen transition, not successful passcode authentication or the home screen.
An ordinary browser tap also changed the keyboard to uppercase. Screen updates
remain very slow, including after touch events have reached the application.

The passcode prompt reflects an unresolved part of the security emulation. No
usable passcode was configured for this prepared image. Live inspection reports
`hasPasscode=1` and `unlockedSinceBoot=0`; the image bypasses SEP-dependent keybag
initialization, and AppleKeyStore startup is disabled because SEP support is
incomplete. Reaching this prompt verifies touch and rendering, not authentication.

A native boot with `--stock-keystore` left the guest AppleKeyStore user client
enabled. The guest mounted its root, reported `init_data_protection: No SEP
present on this device`, and entered userspace. QEMU listed 60 devices and zero
SEP devices. [Guest serial excerpt](../artifacts/ios26-native/stock-keystore/serial-excerpt.log) ·
[QEMU device inventory](../artifacts/ios26-native/stock-keystore/hardware.json)

A working passcode requires an A13 Secure Enclave port and a clean restore
that initializes the guest keybag. The local 23G90 IPSW supplies the SEP
firmware. Inferno's firmware-backed A13 SEP mode also needs a separate boot ROM,
which is absent from the workspace. [Inferno's A13 SEP integration](https://git.chefkiss.dev/AppleHax/Inferno/src/commit/339847a2cd375409cdfcd002c74fe45c06efd6b4/hw/arm/t8030.c#L1354) ·
[Apple's description of keybags](https://support.apple.com/en-my/guide/security/sec6483d5760/1/web/1)

Two native probes started with fresh 32 GiB sparse NAND images. The first
stopped at AES device registration. With the existing AES compatibility
setting enabled, the restore ramdisk mounted and reached `libignition`.
After five minutes the NAND still had zero allocated bytes.
[Initial probe](../artifacts/ios26-native/blank-restore/initial.log) ·
[Compatibility probe](../artifacts/ios26-native/blank-restore/compatibility.log)

Agent Sim drives Apple's iOS Simulator runtime through x86Sim on Linux. Its
lock-screen feature reads SpringBoard's UI state for accessibility snapshots.
The A13 Secure Enclave and device keybag used by SimuWeb are outside that
runtime's hardware model. [Agent Sim lock-screen detection](https://github.com/Developing-Gamer/agent-sim/blob/95e3667d82f98a9eb66a0cd987bb619c2bc58392/hooks/ax.c#L276) ·
[x86Sim architecture](https://github.com/x86sim/x86sim/blob/main/docs/ARCHITECTURE.md)

The browser runs the emulator itself. The local HTTP server serves static code;
firmware and disk blocks are read from browser-selected files. Writes use a memory
overlay that is discarded when the session ends.

## Native display profile

On this macOS workspace, the prepared image can also be booted in native QEMU:

```sh
python3 scripts/run-ios26-native.py
```

The launcher makes private APFS clones of the NAND and small namespaces under
`port/firmware/native-display/`, then uses the verified panel, keybag and software
renderer profile. Native RAM defaults to 4 GiB; `--ram 2048M` selects the memory
profile that also displayed the upgrade screen natively. It keeps six CPUs and
single-thread TCG. Press F5 after PreBoard starts to send the side-button wake.
`--prepare-only` prepares the files without starting an emulator; `--display none`
selects headless capture through the monitor at that directory's `monitor.sock`.
`--stock-keystore` leaves the guest AppleKeyStore user client enabled and uses
`port/firmware/native-stock-keystore` for its writable clone by default.
`--icount 2` selects the instruction clock that also rendered the real upgrade
screen in the native comparison. A separate shift-5 comparison completed early
boot but had not reached PreBoard when its 20-minute observation ended.

## Build and launch

In this prepared workspace, run:

```sh
python3 scripts/run-ios-browser-detached.py
```

This starts the local server and a visible browser, selects the prepared local
files, and boots the verified `fast` profile with `touch=7`. A second launch reuses
the existing instance. It keeps the browser open after the
first display checkpoint. Keep the Mac's lid open. `IOS_HEADFUL=0` selects a
headless test instead. Shutdown and capture commands are described below.

These commands use the configured QEMU/Emscripten source and dependencies already
present under `port/` to rebuild and serve the profile manually. Close any VM
using this runtime before rebuilding it:

```sh
IOS_WASM64_CACHED=1 IOS_WASM64_OUT="$PWD/public/ios-qemu64-touch-v7-cached" bash scripts/build-ios-wasm64.sh
npm run dev -- --host 127.0.0.1 --port 5174
```

Open `http://127.0.0.1:5174/ios/index.html?memory64=fast&touch=7&icount=2&jitThreshold=64`.
This selects the 4 GiB memory64 runtime and instruction-clock profile. Use HTTP so the isolation headers enable
shared WASM memory. The experiment is also linked from the default page's iOS panel.

Select these prepared files from `port/firmware/iPhone12,1_26.6.2_extract/`:

- `kernelcache.release.iphone12b`
- `DeviceTree.no-lcd-notify.dtb`
- `094-95954-090.dmg.aea.trustcache.prefs`
- `094-95954-090.dmg.aea.root_hash`
- `nvme/nvram`, `nvme/nvme.2`, `nvme/nvme.3`, `nvme/nvme.4`, `nvme/nvme.6`, `nvme/nvme.7`

For NAND, select the frozen prepared clone `port/firmware/nvme-browser-source.img`.
The `.prefs` trustcache must match that image's userspace patches. A stock IPSW alone
does not provide this prepared boot environment; the patch history and native
checkpoints are recorded in [IOS_ROADMAP.md](IOS_ROADMAP.md).

Press **Boot iOS**. When PreBoard starts, the side button can wake the display.
The default profile uses the stock driver's extended NVMe timeout flag for slow
browser execution. The
original timeout can be restored with `?standardNvmeTimeout` for debugging.
When the upgrade prompt appears, drag upward from the very bottom edge using the
mouse or one finger. Input is enabled after PreBoard and its first display frame
are ready. Give the guest time to finish the gesture and load the next screen.
Single-finger touch is verified through Enter Passcode. Multiple fingers and
persistent disk writes remain future work; SpringBoard's home screen remains unverified.

## Parallel browser CPU experiment

The experimental `touch=10&parallel=1` profile keeps six A13 CPUs and 4 GiB RAM,
using separate browser workers for CPU execution. Omit `icount` for this profile.
The verified launcher continues to select the single-thread profile while full
parallel boot and interaction are being checked.

The first parallel run mounted root after 77 seconds but exposed an interpreter
argument-spill bug in the 128-bit CASP helper. After that fix, another run exposed
backward counter reads across browser workers. A small six-CPU guest reproduced
169 regressions with the old clock and none with serialized CPUs. The current
candidate uses one shared monotonic host-clock high-water mark and passed three
runs of 600,000 ordered counter samples without a regression.

Run52 subsequently rendered the real upgrade prompt in **25 minutes 36 seconds**,
versus **37 minutes 38 seconds** for the earlier touch run (about 32% less elapsed
time). Its real browser swipe reached Enter Passcode after another 6 minutes
40 seconds, and the keyboard appeared after 7 minutes 32 seconds. Warm keyboard
interaction remained very slow. These are observations under differing host
load, not a controlled benchmark. The profile is not the launcher default;
interaction latency is still unresolved. Captures, per-frame timings and runtime
hashes are under `artifacts/ios26-browser/run52-parallel-clock/`.

Build the small guests with `bash scripts/build-wasm-parallel-test.sh`, then run
`test/wasm-parallel-clock.mjs` and `test/wasm-parallel-casp.mjs` with
`IOS_TEST_RUNTIME=ios-qemu64-touch-v10-cached`. Evidence and rejected performance
experiments are under `artifacts/ios26-browser/performance-2026-11-11/`.

An additional `diskCache=128` experiment keeps up to 128 MiB of source-file pages
in memory for small reads. Large sequential reads remain direct; writable overlay
pages take precedence and own separate storage. The source files are immutable.
The cache passed 1,012 bounded-cache/overlay/EOF checks and the C storage fixture,
including offsets above 4 GiB. A sequential 4 KiB read workload reduced source
calls from 2,048 to 128 (595 ms to 46 ms in that observation). Full-boot impact is
unverified. `node test/ios-disk-cache.mjs` repeats the checks and small-read benchmark;
`IOS_DISK_CACHE_MIB=1 node test/ios-storage.mjs` exercises the C integration.

Run53 tests `touch=11&parallel=1&diskCache=128&fps=5` with the same 4 GiB/six-CPU
configuration. This version can adjust the emulated display timer between 1 and
60 Hz while retaining the normal monotonic CPU clock. The 5 Hz candidate tests
whether reducing display work improves input latency. Native builds retain
60 Hz; full browser boot and interaction under this profile are unverified.

Runtime v12 adds an LRU policy to the bounded compiled-code cache. The policy keeps
recently executed translations instead of evicting in insertion order; `jitLru=0`
selects the older FIFO behavior. In a focused hot/cold fixture the LRU policy created
6,111 instances versus 8,122 for FIFO and returned the same checksum. A full boot with
LRU enabled failed early: the guest asserted in `AppleNVMeRequestPoolTagReserve::Create`
(`AppleNVMe Assert failed: ( 0 != resources )`), IOBSD never appeared, and the kernel
panicked with `Could not initialize wall time` after 60 seconds. The same URL with
`jitLru=0` passed that stage and continued booting, so LRU is the leading suspect and
v12 is not a launcher default. The comparison is archived under
`artifacts/ios26-browser/run54-v12-lru/`; rerun it with:

```sh
# LRU enabled (fails early on this build)
.../ios/index.html?memory64=fast&touch=12&parallel=1&diskCache=128&fps=60&jitThreshold=64
# FIFO control
.../ios/index.html?memory64=fast&touch=12&parallel=1&diskCache=128&fps=60&jitThreshold=64&jitLru=0
```

Run55 reran the FIFO control for 2h44m. With `jitLru=0` the guest passed the wall-time
stage that run54 panicked in, printed `Early boot complete`, and ran userspace through
`backboardd`. It did not reach PreBoard or a display frame before it was stopped. The
cache counters show why: the translated-code cache sat at its 60,000-entry global cap
and churned 7.47M new module instantiations in 44 minutes (~2,828/s), with guest time
advancing only seconds per real minute. The same millions-of-creations behavior appears
in the v11 run53 log, so FIFO eviction is not a usable workaround for the v12 panic.
Run54/55 are archived under `run54-v12-lru/` and `run55-v12-lru-off/`.

Runtime v13 (`touch=13`) replaces the per-hit LRU ring rewrite with second-chance
(clock) eviction: a hit only sets a `used` bit in the entry it already touches, and an
eviction sweep clears bits and moves referenced entries behind unreferenced ones before
retiring from the front. At the 128-entry fixture budget v13 created 6,116 instances
(v12 LRU 6,111, FIFO 8,124) with the correct checksum. A larger 8,064-block working set
under a 4,096-entry budget created 16,102 instances versus 16,198 for FIFO, and the
no-eviction hit-cost benchmark measured about 2% policy overhead (8.5% in the evicting
run). Focused clock, CASP, touch, JIT-cache and disk-cache tests pass. The full v13 boot
is archived under `artifacts/ios26-browser/run56-v13-second-chance/`.

The shared translated-code budget can be overridden independently of each worker's
budget with `globalCache=N` (`0` leaves the per-worker value in force, valid range
16–360,000; memory cost scales with the number of live modules). The run55 counters
make this worth testing when investigating cache churn, but no full boot has been
verified with a raised shared budget.

## Parallel memory-ordering correction (v16)

The parallel candidates through v13 omitted guest memory barriers from generated
WASM. A three-CPU store-buffering fixture observed 3,575 forbidden results in
20,000 rounds under v13. `INDEX_op_mb` now emits `atomic.fence` in compiled code.
The same test exposed a second problem: Binaryen's Precompute pass discarded
`__atomic_thread_fence` in the C interpreter. Asyncify's nested optimization
runners also discarded it even with an outer skip list.

`scripts/build-wasm64-binaryen.sh` builds the pinned optimizer in a separate prefix
with `AtomicFence` marked nonconstant in `PrecomputingExpressionRunner`.
`scripts/build-ios-wasm64.sh` selects that optimizer; the installed SDK is retained.
The compiler probe covers ordinary and Asyncify-instrumented functions. The guest
regression checks the final interpreter and generated modules, then runs 20,000
store-buffering rounds in each execution mode:

```sh
node test/wasm-toolchain-fence.mjs
IOS_TEST_RUNTIME=ios-qemu64-touch-v16-cached node test/wasm-parallel-barrier.mjs
```

The compiler probe retains all three fences. Three repetitions per execution
mode (60,000 rounds each) observe zero forbidden outcomes. Atomic, CASP, clock,
cache, touch and SIO checks pass, as does the 13-check default Linux smoke test.
In [run60](../artifacts/ios26-browser/run60-v16-fences/STATUS.md), v16 rendered
the upgrade screen in **14 minutes 30 seconds**. A real browser swipe reached
Enter Passcode **4 minutes 59 seconds** after pointer-up. The keyboard appeared
at **5 minutes 37 seconds**. The shared cache limit changed from 120,000 to
360,000 during boot, so these times describe the combined configuration. The
launcher still selects v7. Earlier cache-policy panic attributions are
provisional because those runs lacked guest memory barriers. Compiler and
ordering evidence is under `artifacts/ios26-browser/performance-2026-11-25/barrier-fix/`.

### Eviction batch experiment (v17)

The `touch=17` memory64 runtime accepts `jitEvictDivisor=2` through `128`. Each
eviction divides the requesting worker's live instance count by that number,
rounds down, and retires at least one instance. The default divisor is `2`.
Run61 uses `16` to test retiring one sixteenth at a time. The shared limit is
360,000 from boot, and each worker has a 60,000-entry limit.

```sh
python3 scripts/run-ios-browser-detached.py --name run61-v17-evict16 \
  --prefix /tmp/simuweb-ios-run61-v17-evict16 \
  --url 'http://127.0.0.1:5174/ios/index.html?memory64=fast&touch=17&parallel=1&fps=60&jitThreshold=64&globalCache=360000&jitEvictDivisor=16&traceTouch=1'
```

`node test/wasm-cache-eviction-batch.mjs` compares divisors 2, 8, 16 and 32 at
two budgets. All checked results and accounting agreed. Each synthetic run
created 16,102 instances, so smaller batches did not reduce instance creation
in that workload. [Raw fixture data](../artifacts/ios26-browser/performance-2026-11-25/v17-eviction-fixtures.ndjson)
includes guest timer ticks and wall-clock times.

[Run61](../artifacts/ios26-browser/run61-v17-evict16/STATUS.md) reached the
real upgrade screen in **17 minutes 24 seconds**. It recorded fewer instance
creations near six minutes than the live-tuned v16 diagnostic and reached the
first screen later. The two runs used different cache settings during boot.

### JIT timing diagnostics (v18)

Select `memory64=fast&touch=18&jitProfile=1` to have each worker report cumulative
timings every 4,096 translation instances. `moduleMs` covers module-cache lookup
and compilation on misses. `instanceMs` covers creating a WebAssembly instance.
`installMs` covers registering its entry point in the function table. The
browser harness captures `WASM_JIT_PROFILE` rows in the run log. Use a separate
run for performance comparisons because the timers and logging add work.

```sh
IOS_TEST_RUNTIME=ios-qemu64-touch-v18-cached IOS_JIT_PROFILE=1 \
  node test/wasm-cache-eviction-batch.mjs
```

[Run62](../artifacts/ios26-browser/run62-v18-jit-profile/STATUS.md) verified the
profiler during a real firmware boot. Module lookup and compilation accounted
for 84% of the measured JIT setup after root mount and 60% once cache churn
began in userspace. The recorded totals sum those stages across concurrent
workers. The [fixture data](../artifacts/ios26-browser/performance-2026-11-25/v18-jit-profile-fixtures.ndjson)
also records the three timing stages on the synthetic workload.

### Cross-worker module overlap (v19)

Use `memory64=fast&touch=19&parallel=1&jitOverlap=1` to sample worker-local JIT
module-cache misses. The sampler uses fingerprints of the generated WASM bytes
so that every worker selects the same roughly one in 64 blocks. The browser
harness writes `WASM_JIT_OVERLAP` batches and the JIT timing reports. Count
overlap from the harness log with `node test/wasm-jit-overlap-report.mjs HARNESS_LOG`.

[Run63](../artifacts/ios26-browser/run63-v19-jit-overlap/STATUS.md) records the
overlap from a real iOS boot and a separate Chromium benchmark for transferring
compiled modules with their original bytes. The overlap measures duplicate
module constructor requests at the SimuWeb layer. V8 can reuse native code
below that layer, and transfer still needs to reach the target worker in time.

```sh
IOS_TEST_RUNTIME=ios-qemu64-touch-v19-cached node test/wasm-parallel-barrier.mjs
node test/wasm-module-transfer-bench.mjs /tmp/simuweb-barrier-ios-qemu64-touch-v19-cached
```

### Live module sharing (v20)

`memory64=fast&touch=20&parallel=1&jitShare=on` enables peer sharing. The browser
worker relays batches over private ports attached to its QEMU pthreads. Each
CPU publishes a deterministic sample of local misses and can use a delivered
module only after comparing its original WASM bytes. The receiving CPU creates
the execution instance with its own imports. Empty queues, late arrivals and
transport failures fall back to local compilation.

This experiment samples about one in 16 blocks and limits each CPU's total
publications and incoming cache to 4,096 entries and 4 MiB of WASM bytes.
`jitShare=control` selects the same v20 build, JIT timing and worker yield
policy for a run without the relay. The `peer` section of `WASM_JIT_PROFILE`
records modules sent, received and used by each CPU.

In the [first v20 pair](../artifacts/ios26-browser/run64-v20-peer-on/STATUS.md),
sharing reused 13,111 modules in six minutes. The sharing run reached
`backboardd` at 5m32s and the control at 5m43s. Both samples ended in userspace.

The [full v20 pair](../artifacts/ios26-browser/run68-v20-full-sharing/STATUS.md)
reached the upgrade prompt in 11m29s with sharing and 14m00s in the control.
Both accepted a browser swipe and rendered Enter Passcode, after 3m00s and
3m28s respectively. The control included one additional two-minute display
wake retry, which can account for much of the upgrade timing difference. The
sharing run reused 22,346 modules by the final sample and remains opt-in.

## 4 GiB browser build

The guest CPU is AArch64 in both browser builds. Emscripten is the LLVM/Clang
toolchain that compiles QEMU and its libraries to WebAssembly; native macOS
executables cannot run directly in the browser. The original wasm32 runtime has
a 4 GiB total linear-memory limit, shared by guest RAM and emulator allocations.
It therefore uses 2 GiB of guest RAM. The isolated memory64 runtime uses 64-bit
host pointers and supports the same 4 GiB guest-RAM profile as native QEMU.
The original 2 GiB wasm32 experiment remains available without the query parameters;
build it separately with `bash scripts/build-ios-wasm.sh`.

The memory64 SDK and libraries are separate from the existing wasm32 toolchain:
Emscripten 7.0.0 in `port/emsdk64`, libffi 3.5.2 in `port/wasm64-src/libffi`, and
the installed dependencies in `port/wasm64-target`. With those sources present:

```sh
bash scripts/build-ios-wasm64-deps.sh
bash scripts/build-ios-wasm64.sh
IOS_WASM64_JIT=1 bash scripts/build-ios-wasm64.sh
bash scripts/build-wasm64-library-tests.sh
node test/wasm64-libraries.mjs
bash scripts/build-wasm-memory64-test.sh
IOS_TEST_RUNTIME=ios-qemu64-jit node test/wasm64-smoke.mjs
bash scripts/build-wasm-atomic-test.sh
IOS_TEST_RUNTIME=ios-qemu64-jit node test/wasm-atomic.mjs
python3 scripts/build-wasm-floating-test.py
IOS_TEST_RUNTIME=ios-qemu64-cached node test/wasm-floating.mjs
```

`?memory64&icount=5` selects QEMU's portable interpreter;
`?memory64=jit&icount=5&jitThreshold=64` selects the separate JIT runtime. Both
allocate 4 GiB guest RAM. The JIT tests cover high host pointers, an AArch64 MMU
mapping above 32 GiB, 128-bit helper arguments/returns, MMIO, instruction-clock
accounting and repeated cache eviction. Those older profiles have not completed
the full display test; use the verified `fast` profile above. They do not change
the default Linux guest.
The atomic fixture additionally checks pair exclusives, CASP success/failure,
LDADD, SIMD and floating-point helpers with low RAM and the high end of 4 GiB
guest RAM. It explicitly selects interpreter/JIT modes on a small generic `virt`
fixture; full iOS continues to use t8030/A13.
The floating-point fixture compares raw result bits against exact rational
references for addition, multiplication, division and fused multiply-add. It also
checks unsigned nearest-away conversion and comparison flags in interpreter/JIT
modes with low and high memory, including display-timer arithmetic inputs.

An additional performance candidate is isolated from the active JIT runtime:

```sh
IOS_WASM64_PERF=1 bash scripts/build-ios-wasm64.sh
IOS_TEST_RUNTIME=ios-qemu64-perf node test/wasm64-smoke.mjs
IOS_STORAGE_RUNTIME=ios-qemu64-perf bash scripts/build-wasm64-storage-test.sh
IOS_STORAGE_RUNTIME=ios-qemu64-perf node test/ios-storage.mjs
```

`?memory64=perf&icount=5&jitThreshold=64` selects that candidate with a 1 GiB
translation cache, cached host-core count and growable shared-buffer views. Its
high-memory, clock, cache-eviction and storage checks passed. It has not completed
a full iOS display test. The small helper benchmark improved about 2%; that does
not establish a faster iOS boot. Do not rebuild or overwrite a runtime directory
while its VM is running: newly created pthreads load that runtime's ES module.

The separate `cached` candidate adds a bounded cache of immutable compiled TCG
modules. Execution instances and their imports are still created separately.
Cache lookups compare all source bytes, including after hash collisions; the
cache retains at most 60,000 modules and 256 MiB of source bytes. Select it with
`?memory64=cached&icount=2&jitThreshold=64` after building and checking it:

```sh
IOS_WASM64_CACHED=1 bash scripts/build-ios-wasm64.sh
bash scripts/build-wasm-module-cache-test.sh
node test/wasm-module-cache-unit.mjs
node test/wasm-module-cache.mjs
IOS_TEST_RUNTIME=ios-qemu64-cached node test/wasm64-smoke.mjs
IOS_TEST_RUNTIME=ios-qemu64-cached node test/wasm-atomic.mjs
```

Its guest eviction check wraps the 15,000-entry QEMU metadata ring while keeping
64 execution instances, and checks that retired code reuses compiled modules.
High-memory and atomic checks pass with the integrated cache. The archived
November 9 cached runtime is byte-identical to the diagnostic runtime used for
the earlier 83-minute full browser display checkpoint.

The verified `fast` profile adds typed C/WASM helper adapters, avoids redundant
copies and parsing on module-cache hits, and retains up to 60,000 active translated
instances instead of 15,000. All emulation still runs inside the browser.
The generic helper path remains available with `SIMUWEB_WASM_NATIVE_HELPERS=0`.
Graphics with 16 KB pages, floating-point, atomic, high-memory/128-bit helper and
cache checks pass. Guest initialization counters and timeout loops are unchanged.
The full-boot milestones, exact runtime hashes and source snapshot are in the
Run41 evidence directory linked above.

For renderer diagnosis, an isolated `diagnostic` build adds a bounded execution
trace shared with the test page. It records the first visit to at most 1,024 guest
PCs in a selected range, including cold interpreted blocks and compiled blocks,
with their 64-bit general registers. It does not write guest memory. Tracing is
disabled initially; use this profile with single-threaded TCG.

```sh
IOS_WASM64_DIAGNOSTIC=1 bash scripts/build-ios-wasm64.sh
node test/wasm-tb-trace.mjs
IOS_TEST_RUNTIME=ios-qemu64-diagnostic node test/wasm-floating.mjs
bash scripts/build-wasm-graphics16k-test.sh
node test/wasm-graphics16k.mjs
```

Select `?memory64=diagnostic&icount=2&jitThreshold=64`. The trace fixture checks
both execution paths and verifies unchanged guest floating-point results.
The diagnostic runtime also passes the low/high-memory floating-point checks
and the carry regression. The graphics fixture checks SIMD geometry, integer
to double conversion, and unaligned 128-bit transfers across a 16 KB page
boundary through a virtual address above 32 GiB. It passes with low and high
physical memory in the interpreter and JIT. Its fixture CPU is `max`, which
advertises 16 KB granules; the full iOS target remains `apple-a13-cpu`.
It also covers a compositor transform that exposed a skipped-lane bug in
`tcg_gen_gvec_cmps`: its scalar fallback advanced eight bytes between four-byte
lanes. The corrected fallback updates every lane. The archived previous runtime
fails this regression; the corrected runtime passes with both execution paths.
The corrected diagnostic runtime rendered the real upgrade screen in the full
iOS boot; its text rectangle is positive at `(226, 1639, 376, 89)`, matching native.
Keep a running boot's runtime files unchanged, including its pthread module.
`IOS_WASM64_OUT=/absolute/output/path` publishes a candidate build separately.

## Validation

With the Vite server running:

```sh
bash scripts/test-wasm-glib.sh
bash scripts/test-wasm-ffi.sh
bash scripts/test-wasm-nvme.sh
bash scripts/build-wasm-storage-test.sh
node test/ios-storage.mjs
bash scripts/build-wasm-carry-test.sh
node test/wasm-carry.mjs
python3 scripts/build-wasm-cold-bench.py --passes 16 --output jit-cache.bin
node test/wasm-jit-cache.mjs
node test/wasm-icount.mjs
node test/ios-browser.mjs
```

The iOS browser harness loads the local prepared files, watches for kernel panics,
wakes the display after PreBoard starts, and rejects a wholly black or white frame.
On success it captures the actual canvas pixels in `artifacts/ios26-browser/`
and preserves the first mixed frame as `<trace-prefix>-checkpoint.png`, even if a
later capture records a sleeping display.
The trace prefix also records `-full-serial.log`, retaining overlapping snapshots
as the page's bounded log rolls over; any missing overlap is marked explicitly.
Cold startup is still slow. The faster detached 4 GiB run completed early boot in
6 minutes 16 seconds, started PreBoard at 28 minutes 14 seconds, and captured the
upgrade screen at 36 minutes 53 seconds on this Mac, versus about 83 minutes
previously. Earlier runs were slower;
these timings are observations, not a performance guarantee. The harness defaults
to the verified faster profile and a three-hour timeout.
Keep the host awake during the test; host suspension pauses the emulated machine.
`IOS_BASE_URL`, `IOS_NAND` and `IOS_TIMEOUT` override the page, NAND file and timeout.
`IOS_CONTROL=1` accepts `wake`, `capture`, `stop` and `extend` on standard input; `extend`
adds one hour to the harness deadline. Use an interactive terminal to keep stdin open.
`stop` captures the current state and closes the browser cleanly.
Diagnostic commands `pause`, `regs`, `read CPU ADDRESS LENGTH`, `phys ADDRESS LENGTH`
and `resume` use the
existing shared-memory bridge. Reads are limited to 4096 bytes and do not modify
guest memory. Pause/register/read/resume was checked against a known kernel string.
`IOS_HOLD_ON_PANIC=1` preserves and pauses a panicked guest for inspection instead of
closing the browser immediately. The harness retries a side-button wake every two
minutes while PreBoard is starting and the initial black surface remains.
`IOS_HOLD_ON_TIMEOUT=1` keeps the guest running when the configured deadline is
reached, so an extended diagnostic session is not lost. Stop that harness when
inspection is finished.
`IOS_HOLD_ON_CHECKPOINT=1` captures the first visible userspace frame and leaves
the guest running for inspection until `stop` is requested.
The diagnostic runtime supports `trace-start BEGIN END`, `trace-stop`, and
`trace-dump OUTPUT.json`. Starting a trace briefly pauses and resumes the guest
to configure the host buffer. `inspect SOURCE.js OUTPUT.json` evaluates a trusted
local page expression and saves its result through the harness, without opening
a Node inspector.
`inspect test/ios-cache-stats.js OUTPUT.json` snapshots each worker's active,
created and retired translated-code counts. `profile SECONDS [DIRECTORY]` samples
every runtime worker with the browser's CPU profiler and writes one `.cpuprofile`
plus `summary.json`; it also works while the guest is paused. The sampling path is
self-tested by `node test/browser-worker-profile.mjs` and does not open a
listening inspector port.
For the prepared 23G90 image, `inspect test/ios-render-snapshot.js /tmp/render.json`
captures the renderer and layer rectangles using read-only RAM diagnostics.
It reports a waiting state until backboardd has initialized.

For a long boot that must survive a terminal-session reset, use:

```sh
python3 scripts/run-ios-browser-detached.py --prefix /tmp/simuweb-ios-detached
```

This starts the localhost server and harness in independent sessions and records
their process IDs in `/tmp/simuweb-ios-detached-process.json`. On macOS, an idle-sleep
assertion follows the harness lifetime; keep the lid open. Append newline-terminated
commands to `/tmp/simuweb-ios-detached-control.txt`, for example:

```sh
printf 'capture\n' >> /tmp/simuweb-ios-detached-control.txt
printf 'stop\n' >> /tmp/simuweb-ios-detached-control.txt
```

`IOS_CONTROL_FILE` also enables this command channel when launching the harness directly.
The detached launcher defaults to the verified faster profile and a twelve-hour
deadline with guest preservation enabled. `--url` can select an explicitly built
diagnostic profile instead.

The default Linux production build is checked separately with `npm run build` and
`npm run test:smoke`. Its 13 checks passed after the iOS panel update.
