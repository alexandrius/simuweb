# Running the iOS Simulator runtime in WebAssembly

Status: **SHIPPED (browser W5).** The unkernel WASM Linux kernel runs the
arm64 iOS simulator runtime and the SimuWeb UIKit fixture in headless
Chromium, offline, at 30 FPS with a real browser canvas click measured at 168.8-240.6 ms (fixture trigger-to-frame 142.6-225.4 ms). The QEMU-WASM plan below is
superseded by the unkernel web SDK.

## Why the v86 route stopped

The verified v86 work runs x86Sim 0.7.5 inside an emulated x86-64 Linux guest.
x86Sim then translates the ARM64 simulator runtime to x86-64 with Dynarmic.
That is three layers: v86's x86-64 JIT, x86Sim's runtime, and Dynarmic's
ARM64-to-x86-64 JIT. The measured cost is about 100x native:

- x86Sim reaches Home in about 16 s on a native Linux x86-64 host.
- The same boot takes about 25-30 minutes inside v86.
- A 4-CPU v86 run published three frames in 33 minutes and then the parallel
  vCPU worker trapped (`EXC_BREAKPOINT`, `SIGTRAP`).
- One guest frame copy took 5.9 s.

Tuning timeouts and the app-launch loop cannot close a 100x gap. The v86
results remain useful as a VKMTL/transport proof and as a regression fixture
(the 91-pixel clear/readback test), but not as the product path.

## Why x86Sim's translator cannot simply be recompiled

x86Sim is Linux x86-64 only. Its `linux/arm64jit` (Dynarmic fork) emits x86-64
machine code at run time and executes it. A WebAssembly target cannot execute
generated x86-64. Reusing x86Sim would mean writing an ARM64-to-WASM backend
for Dynarmic and porting Darling, `darlingserver`, the Mach servers and the
host shims to Emscripten. That is a larger and more fragile port than using the
AArch64 engine this repository already has.

## Chosen architecture: one emulation layer

```
Browser tab
  UI shell + canvas + touch
        |  SharedArrayBuffer framebuffer, input events
  Web Worker
    QEMU aarch64-softmmu (WASM, threaded TCG)
      ARM64 Linux guest (Debian/Ubuntu cloud image, systemd)
        Darling (ARM64)                    <- macOS userland, no JIT
          iOS simulator runtime (.simruntime, ARM64 Mach-O)
            simshim / simhost / simfb / simhid / darlingserver
              the simulator device and the app
```

Only QEMU's TCG translates instructions (ARM64 to WASM). The iOS runtime is
ARM64 and runs natively inside the guest, so Dynarmic is not used. This removes
the v86 x86-64 layer and the nested JIT. The existing `port/qemu-wasm` tree
already builds `qemu-system-aarch64` to WASM with threaded TCG and is the same
engine behind the t8030 iOS 26 experiment.

## Host environment and native ground truth (verified)

The development host is **arm64 macOS (Apple Silicon, 10 cores, 16 GiB)** with
Xcode and the real **iOS 27.2 (24B8117)** simulator runtime installed. This
gives us a free reference implementation and the exact arm64 Mach-O set the
port must run.

- `xcrun simctl` has a `SimuWeb UIKit Reference` device (iPhone 18 Pro class).
- `FpsAnimatedFixture.app` (`dev.simuweb.Touch`, arm64) launches natively and
  its `CADisplayLink` markers visibly change between frames. Two captures
  400 ms apart show different bar patterns, so the fixture and the 8-bar
  visible-frame probe are correct. This is the native baseline the WASM port
  must match (10 FPS, tap < 500 ms).
- The iOS 26.6.2 full-device `t8030` browser path boots the *device* OS in
  14-37 minutes and cannot host an installable UIKit app, so it is not a
  substitute for the simulator-runtime path.

Resource state: the approved cache cleanup freed about 17 GiB, and Lima 2.3
with Apple's Virtualization.framework (`vz`) now runs a Debian 13 arm64 VM
(`limactl shell w0`, 4 vCPU / 6 GiB, glibc 2.41). This is the W0 environment.

## W0 progress log

- 2026-12-01: `limactl start --vm-type=vz template://debian` gives a native
  arm64 Debian 13 VM. `uname -m` is aarch64.
- Darling `master` configures **natively for aarch64**: its CMake detects the
  host (`_HOST_ARCH_ARM64`), defaults `DARLING_ARCHS=arm64`, and builds no i386
  slice (`-DTARGET_I386=OFF`).
- First build blocker: `darlingserver/duct-tape/src/task.c` hardcodes
  `x86_DEBUG_STATE32/64/COMBINED` in `task_get_state`/`task_set_state`; those
  constants are absent on arm64 (the build stopped at 5011/7132). The arm64
  machine task (`osfmk/arm64/machine_task.c`) already implements
  `ARM_DEBUG_STATE`, `ARM_DEBUG_STATE32`, `ARM_DEBUG_STATE64` and
  `ARM_LEGACY_DEBUG_STATE_COUNT`.
- Fixes saved in `docs/patches/`:
  - `darlingserver-upstream-arm64-debug-state.patch` and
    `darlingserver-arm64-debug-state.patch` (upstream and x86Sim fork).
  - `corecrypto-darling-endian.patch`: do not include Linux `endian.h` from
    Apple-targeted Corecrypto; Clang already supplies the endianness macros.
  - `darling-system-hostcerts-component.patch`: `hostcerts` links `Security`,
    so it cannot be built in a system-only configuration. It is gated to the
    `cli`/`dev_gui_common` components that provide `Security`.
- With those fixes, the upstream `system` build completes and installs to
  `/usr/local`. `darling shell echo Hello world` works, and the staged arm64
  macOS `hello-arm64` Mach-O prints `hello arm64 from darling`.
- Apple's 17 GB iOS 27.2 RuntimeRoot is mounted read-only at `/runtime` in the
  VM through Lima; no 17 GB copy is needed.
- Upstream Darling alone is **not sufficient** for W0: after rewriting an
  iOS-simulator binary's `LC_LOAD_DYLINKER` to `/usr/lib/dyld_sim` and signing
  it, even a trivial `puts()` program aborts in `dyld_sim` with
  `fcntl(F_ADDFILESIGS_FOR_DYLD_SIM) failed with errno=22`. Upstream's fcntl
  emulation handles `F_ADDFILESIGS`/`F_ADDFILESIGS_RETURN` but not the simulator
  variant; x86Sim's XNU fork implements it. This is the concrete loader blocker.
- `scripts/patch-macho-dylinker.py` performs the bounded, in-place
  `LC_LOAD_DYLINKER` rewrite used by the W0 probe.
- The `x86sim/darling` fork now builds natively on aarch64 after these additional
  fixes (all saved in `docs/patches/`):
  - open/openat and readlink/readlinkat differences for arm64 Linux;
  - `__NR_stat` → `newfstatat` and `struct stat64` → `darling_stat64_t`;
  - `copyinmsg`/`copyoutmsg` macro collisions with arm pmap headers;
  - x86 `fastcontext.cpp` replaced by glibc context on arm64;
  - arm64 16-byte stack alignment and a separate dylinker load slot in `mldr`.
- `darling shell echo Hello fork` works from the fork installed at
  `/opt/darling-x86sim`.
- Native simulator attempt: with `SIMULATOR_ROOT`, Darling's own dyld now loads
  Apple's `dyld_sim`, maps `dyld_sim_shared_cache_arm64` (plus `.01`), and loads
  the runtime's libSystem/objc/libc++. The remaining failure is the simulator's
  host `libsystem_platform.dylib`/`libsystem_kernel.dylib`/
  `libsystem_pthread.dylib`: Darling only has macOS-platform copies, and Apple's
  dyld_sim rejects them for an iOS-simulator process. x86Sim solves this with
  generated iOS-simulator stub dylibs; a native path still has to be built or
  an overlay with compatible host libs provided.
- This is the current W0 blocker: not the emulator and not `dyld_sim` loading,
  but the host libSystem ABI/platform bridge. The next experiment is a writable
  runtime-root overlay containing iOS-simulator host-lib stubs (or porting
  x86Sim's stub builder to native arm64).
- Overlay experiment: an overlayfs at `/runtime-sim` (lower `/runtime`, upper
  writable) works inside Darling's container and lets files be injected at
  runtime-root paths. Retagging Darling's `libsystem_platform/kernel/pthread`
  from `MACOS` to `IOSSIMULATOR` gets dyld_sim past the platform check, but the
  process then crashes in the runtime shared cache's malloc, not objc:
  `pc=0x1c00e8cf8`, `lr=0x1c00c499c`, `fault=0xdeaddeaddeaddead`
  (`libsystem_malloc.dylib`). The fault address is libmalloc's poison value.
- x86Sim solves this by overwriting every exported function of the cache's
  `libsystem_malloc` with native heap implementations (`arm64jit/malloc.cpp`,
  `gheap.cpp`); that is the concrete next porting task. The emulator and
  `dyld_sim` are no longer the unknown: the host-libSystem/malloc bridge is.
- Disassembly of the faulting cache image (`libsystem_malloc.dylib`,
  `pc=0x1c00e8cf8`) shows `adrp x8, 0x22e16c000; ldr x8,[x8,#0x148];
  ldr x0,[x8]`. The global at `0x22e16c148` contains `0xdeaddeaddeaddead`, so
  the fault is a cache `__DATA`/fixup value that was never rebound, not a heap
  free-list bug.
- `DYLD_PRINT_INITIALIZERS=1` shows only
  `/Volumes/SystemRoot/runtime-sim/usr/lib/libSystem.B.dylib` initializers run
  before the crash; `libsystem_malloc`’s `__malloc_init` never completes, so
  `malloc_zones` is still the poison sentinel when `libSystem.B` calls
  `malloc_zone_unregister`.
- Interposition attempt: `port/mallocshim/mallocshim.c` builds an
  iOS-simulator dylib with `__interpose` tuples for malloc/free/calloc/realloc
  and the zone API, backed by a low-address `vm_allocate` bump heap. dyld does
  load it and reports `has interposing tuples so cannot be delayed`, but the
  crash is unchanged: inserted libraries are loaded after libSystem's
  dependencies, and the cache's intra-image `malloc_zone_unregister` call
  bypasses interposition. The shim also exports
  `darling_sim_mallocshim_install()` to patch the cache text, but the early
  `___libkernel_init` hook cannot resolve it before the crash.
- Next: arrange for the shim's `install()` to run from the runtime
  `libSystem.B` initializer itself (or from a hook that is guaranteed to have
  the shim mapped), then patch the cache's malloc/zone exports before first
  use. This is the remaining W0 bridge.
- Zone-slot experiment in `___libkernel_init`: point the cache's poisoned
  `malloc_zones` slot (`0x22e16c148`) at an array containing a fake zone. The
  `malloc_zone_unregister` crash disappears, and initialization gets past the
  zone count (`0x22e16c158`). Filling a full `malloc_zone_t`
  (`size/malloc/calloc/valloc/free/realloc/destroy`) still ends at
  `pc=0x50202dbf8`, `fault=0x18`. Fault-map logging identifies that PC as
  `lsl::Lock::lock()` in `dyld_sim` (`0x502000000` base), calling
  `os_unfair_lock_assert_not_owner` with a null lock. dyld_sim's own lock
  globals are therefore still uninitialized at this point.
- Making `malloc_zone_register/unregister` return avoids that lock but
  resurrects the `0xbad4007` jump. The remaining problem is now clearly the
  runtime's own initializer/lock state, not just the cache zone array.
- Fault-stack mapping for the original crash (without the fake zone) gives the
  exact chain:
  - `libSystem.B` initializer (`0x25a1cf0c8`, `0x25a1cf388`)
  - → `libsystem_blocks` (`0x25b399000`)
  - → `libsystem_kernel` (`0x5310dc380`, `0x5310c7620`, `0x531047a7c`)
  - → cache `libsystem_malloc` (`0x1c00e8cf8`).
  So `malloc_zone_unregister` is reached from libSystem’s own initializer via
  libsystem_blocks before `__malloc_init`/dyld_sim’s `lsl::Lock` globals are
  ready.
- Next: initialize/replay dyld_sim’s own locks/initializers before libSystem’s
  initializer, or replace the cache malloc exports from a hook that runs in
  `libSystem.B` after that initializer state is ready.
- Negative results: zeroing the cache zone counter (`0x22e174320`) does not
  avoid the crash; replaying dyld_sim’s `__mod_init_func` constructors from
  `___libkernel_init` aborts with `elfcalls not found?`, i.e. that hook is
  earlier than dyld_sim’s own runtime setup. Both experiments were reverted.
- Pre-shim route: `port/mallocshim/preshim.c` builds a dylib whose
  `LC_LOAD_DYLIB libSystem` is removed after linking, giving a dependency-free
  constructor that uses raw `svc` syscalls. dyld_sim refuses to load it even
  after re-signing: `Library not loaded: /Volumes/SystemRoot/work/preshim.dylib`.
  So a no-libSystem dependency cannot run before libSystem in this runtime.
- Return-site trampoline: patched `___libkernel_init`’s return address to a
  naked arm64 trampoline that saves all registers, calls an installer, restores
  the original 16 bytes, and branches back. It builds and fires, but the
  continuation is corrupted (`pc=0xbad4007`, SIGBUS), so the trampoline does not
  preserve the runtime’s continuation state. Reverted.

### unkernel as the WASM engine

`pithings/unkernel` (Linux 7.x compiled to wasm, aarch64 user programs on
`kwemu`) is a better fit than QEMU TCG for W1/W2. Under Node 24 (JSPI) it boots
Debian 13 aarch64 to a shell in about 0.06 s kernel time, and the full Darling
stack runs:

- The x86Sim Darling install is mounted from the host at `/work` and symlinked
  to `/opt/darling-x86sim`.
- `sudo env DARLING_NOOVERLAYFS=1 darling shell echo Hello-unkernel` succeeds;
  unkernel's erofs root cannot host Darling's kernel overlay, so Darling uses
  its `copy` prefix mode for now.
- Apple's RuntimeRoot is mounted read-only through 9p at `/runtime`; `dyld_sim`
  and both shared-cache subcaches are visible without copying 17 GB.
- The simulator hello reaches the same `libsystem_malloc` poison crash as the
  native VM, so the remaining blocker is reproducible in the fast wasm engine.
- W1/W2 are therefore effectively demonstrated as an engine path; the
  simulator bridge remains W0's blocker. QEMU TCG is no longer the critical
  path, but its artifacts stay for regression.

### 2026-12-02: W0 loader breakthrough (hello-ios-sim exits 0)

The simulator hello now completes:

```
hello ios simulator
hello-status=0
```

This is under unkernel with the runtime root at `/runtime` and
`DYLD_INSERT_LIBRARIES=/work/mallocshim.dylib`. The pieces that mattered:

- **`__libkernel_init` interposition.** The shim interposes the symbol, runs
  the cache malloc installer, then calls the real implementation. Under
  Darling, `dlsym(RTLD_NEXT, ...)`, `dlopen(... RTLD_FIRST)`, and the
  `__interpose` data relocation all resolve back to the interposer. The real
  function is in Darling's loaded `libsystem_kernel` (UUID `cc8f...`, not the
  zero-text cache image) at image base + `0x32adc`; calling it unblocks
  libSystem's initializer.
- **TSD rewrite constant.** `mldr`'s pair matcher used `0x927DF000` as the
  `AND Xd, Xn, #~7` opcode, but the assembler emits `0x927DB000` for
  `and x8, x8, #0xfffffffffffffff8`/`#~7`. The matcher therefore rewrote
  nothing. Fixed in `src/startup/mldr/tsd_rewrite.h`. The dyld_sim copy that
  actually executes is at `0x502000000` (a different copy from the one mldr
  maps at `0x1000000000`), so `mallocshim` also scans and rewrites its two
  TSD pairs at runtime.
- **LDAPR.** kwemu does not implement ARMv8.3 `LDAPR`. Apple's cache uses
  `ldapr x`, `ldapr w`, `ldaprh`, and `ldaprb`. A SIGILL handler rewrites each
  to the stronger `ldar` form in place, flushes the icache, and returns. Four
  patches were needed for `hello-ios-sim` before it reached `main`.
- The initializer chain then ran through libc++abi/libc++, CoreFoundation and
  Swift without the earlier `libsystem_malloc` poison fault.

### UIKit fixture status

`FpsAnimatedFixture.app/SimuWebTouch` has `LC_LOAD_DYLINKER=/usr/lib/dyld_sim`;
`scripts/patch-macho-dylinker.py` rewrites it to `/usr/lib/dyld` so Darling's
dyld loads the runtime. With the same shim it now runs libc++abi, libc++,
CoreFoundation and Swift initializers. `libsystem_featureflags` traps with
"BUG IN CLIENT OF LIBFEATUREFLAGS: No SIMULATOR_ROOT"; the shim builds
`environ` from the `envp` argument of `__libkernel_init`, appends
`SIMULATOR_ROOT` and `SIMULATOR_SHARED_RESOURCES_DIRECTORY`, and points the
cache `_NSGetEnviron` GOT slot at it. The fixture then stays alive past those
initializers. It is not yet producing frames; the remaining work is the
UI/render/HID service or run-loop wait it blocks on.

### 2026-12-02: UIKit fixture reaches scene setup

With the loader fixed, the SimuWeb fixture loads UIKitCore, Swift,
CoreFoundation, BaseBoard, Network, CoreML and Montreal and reaches UIKit
scene/window setup. The remaining runtime gaps are host services:

- No display service: `BKSDisplayServicesStart` traps, and QuartzCore's
  `CADisplayLink` creation returns NULL / faults in `CA::Display::DisplayLink`.
  The shim stubs display-start to success and provides page-aligned malloc
  pages for objc's autorelease pool. A timer variant of the fixture avoids its
  own CADisplayLink, but UIKit still creates one internally.
- No render/framebuffer or HID service is connected yet.
- kwemu lacks ARMv8.3 `LDAPR` and ARM64 TBI. The shim emulates LDAPR in the
  SIGILL handler (load + register write + PC advance) and emulates tagged
  integer loads/stores in the SIGSEGV handler by masking the top byte.
- The simulator process now runs well past libSystem/libc++/CoreFoundation and
  into UIKit; the next work is the display/render/input service boundary.

### 2026-12-02: service layer is the remaining W0 blocker

`hello-ios-sim` still exits 0 with the latest shim. The UIKit fixture now
loads UIKitCore/BaseBoard and reaches scene/window setup, and a minimal
software UIKit probe (`UIGraphicsImageRenderer` + `renderInContext:`) runs
through UDOT/TBI emulation. Both stop at the same missing layer: QuartzCore's
real `CADisplayLink` factory runs the shim's 0x58/0x80 zone allocations but
still hands its caller a null object, and a synthetic static display-link
object faults in the update path. That path requires a real display,
CARenderServer and HID/BackBoard service graph. The allocator, TSD, LDAPR,
UDOT and TBI shims are necessary but not sufficient; the host service layer is
the next work item. x86Sim's arm64 `libsimshim.dylib` (byte-identical to the
local payload copy) loads and runs its initializers but only stubs SurfBoard
headset/display-on; it does not create a `CADisplayLink`. The real requirement
is the simulator system services (`launchd_sim`, SpringBoard, `backboardd`),
which direct app execution under Darling does not start. The next step is to
boot that userspace (or reuse x86Sim's host stack), not to add another shim.

### 2026-12-02: launchd_sim starts under Darling

The runtime's `sbin/launchd_sim` is arm64/IOSSIMULATOR and already loads
`/usr/lib/dyld`, so it runs under Darling. Its libmalloc xzone allocator
trapped with "BUG IN LIBMALLOC: couldn't find executable_boothash"; the shim
now writes `executable_boothash=<64 hex chars>` into the reserved tail of the
original apple vector in place (mldr reserves ten slots and currently fills
five). With that, `launchd_sim` passes libSystem initialization and LDAPR
emulation, loads its initializer, allocates, and keeps running instead of
trapping. The next probe is which system services it starts
(backboardd/SpringBoard) and how far they get.

### 2026-12-02: launchd_sim bootstrap path is wired

`mksimdevice.py` from the x86Sim payload now generates a real device tree
against the mounted runtime: `LaunchDaemons` with backboardd, SpringBoard,
runningboardd, configd_sim and syslogd; `LaunchAngels`; `capabilities.plist`;
`sim.env`; and `data/var/run/launchd_bootstrap.plist` with Darling paths under
`/Volumes/SystemRoot/work/device-a64`. The arm64 `simhost` was rebuilt as a
macOS host binary and extended to take `K=V` arguments, apply them only in the
child, and exec launchd_sim. `launchd_sim` gets past libSystem/xzone
(`executable_boothash` in the apple vector) and loads its initializer. It is
then killed by SIGILL before any job starts: `simhost` logs
`launchd_sim killed by signal 4`, and no job logs are created. The guest
crash handler and its re-install watchdog never see the signal, so the next
work is the loader/signal path (mldr/dyld_sim or launchd's signal reset), not
another allocator shim.

The host `libsystem_kernel`'s `_elfcalls` is now populated from the simulator's
`elf_calls=` apple pointer, so launchd gets past
`__darling_elf_postfork_child` and reaches its ctor (`MALLOCSHIM-HOST-ELF-SET`).
It still dies by SIGILL before jobs; the host `__simple_abort` at
`0x300dac288` remains. Patching the host dylib's NULL postfork branch and
`__simple_abort` entry did not unblock it. A prefix inspection showed
`/root/.darling/usr/lib/system/libsystem_kernel.dylib` is a regular copy and
did have the patched bytes, so `__simple_abort` is not the trapping path (or
another mapping is used). The original host dylib was restored and
`hello-ios-sim` re-verified at status 0. Separately, a missing local
`find_cache_image_base` definition made dyld drop all interpose tuples;
defining it restored `hello-ios-sim` (`hello-status=0`).

The direct fixture path was also run with the generated `sim.env`, `libsimshim`
and the arm64 SimFramebuffer/SimulatorHID frameworks. It loads through
UIKit/IconServices but blocks in a Darling dserver RPC
(`dserver_rpc_explicit_interrupt_enter: BAD SEND STATUS: -111`); PC samples
stay in host libraries (`0x5b20454d0`, `0x30000adad0`) and no `SIMUWEB_FRAME`
lines appear. Both paths are now blocked at the Darling host service/RPC
boundary.

## De-risking order

The plan's largest unknown is not QEMU; it is whether **Darling arm64 can load
and run Apple's arm64 simulator runtime** at all. Validate that before touching
the browser:

- **W0 (native arm64 Linux).** Boot an arm64 Linux VM with hardware
  acceleration (Apple Hypervisor via QEMU/lima), build Darling arm64, and run
  `dyld_sim` plus the fixture app against the simulator runtime. This is fast
  iteration and proves the userland. It needs a VM image and a few GiB.
- **W1 (WASM engine).** Boot the same arm64 Linux image under the existing
  `qemu-system-aarch64` WASM build with `virt` + virtio-blk, confirm the device
  config (`CONFIG_ARM_VIRT=y`, `CONFIG_VIRTIO_BLK=y`, `CONFIG_VIRTIO_PCI=y`,
  `CONFIG_VIRTIO_GPU=y`, `CONFIG_PCI=y` are all present), and measure TCG speed.
- **W2+.** Move the validated Darling rootfs into the WASM guest image and add
  the framebuffer/touch bridge.

If W0 fails (Darling arm64 cannot run the runtime), the WASM port is not
viable and the handoff should say so before more is invested.

## What already exists

- `port/qemu-wasm`: QEMU with a WASM TCG backend, built with the local Emscripten
  3.1.50 SDK (`port/emsdk`).
- `scripts/build-ios-wasm.sh`: rebuilds the t8030 runtime into
  `public/ios-qemu`.
- `public/qemu/`: prebuilt Stage 1 AArch64 Linux runtime (raspi3ap, Buildroot).
- `public/ios/` and `scripts/run-ios-browser-detached.py`: the full-iOS 26 t8030
  experiment, a framebuffer bridge, side/volume buttons and single-finger touch.
- Verified full-iOS browser results: the real upgrade screen and Enter Passcode,
  at 14-37 minutes cold boot and minutes per later update. That path boots the
  kernel, APFS, NVMe and the whole device stack; it is heavier than the
  simulator runtime.
- Darling upstream added initial ARM64 host support in November 2026 (PRs
  #1753 / #1818). Real arm64 Mach-O binaries load and run under `darling shell`
  on aarch64 Linux.

## Why this can reach 10 FPS where v86 could not

The benchmark app only needs a flat background, a button and eight small
markers toggled by `CADisplayLink`. It is not a full SpringBoard transition.
With one TCG layer, the per-frame cost is the app's UIKit commit plus TCG
translation of already-hot blocks. A checkpoint resumes at the running app, so
the 15-30 minute guest boot is paid once per image, not per measurement.

The remaining budget is measured work: a simple frame may land at a few to
tens of frames per second. The first task is to measure it, not to assume it.

## W0 arm64 service and frame milestone (December 3, 2026)

- `launchd_sim` now gets past the guest cache/loader faults:
  - the shim proactively patches `ldapr`/`ldaprb`/`ldaprh`/`ldaprx` in the
    main executable, `libdispatch` and `libswiftCore` (359 in libswiftCore),
    in addition to the SIGILL LDAPR/TBI emulation;
  - the host `libsystem_kernel` `_elfcalls` is populated from the simulator's
    `elf_calls=` apple pointer;
  - x86Sim's **tank child** is restored in `simhost`
    (`XPC_SIMULATOR_HOLDING_TANK_HACK=<pid>`); setting it to `0` made
    launchd's `waitpid()` reaper see an unexpected result and abort.
- `launchd_sim` starts job proxies for `syslogd`, `backboardd`, `SpringBoard`,
  `runningboardd` and `configd_sim`. It then dies with SIGSEGV on a
  null+`0x818` dereference inside launchd, before the proxies exec the real
  daemons; no job log files appear. The live SpringBoard/backboardd
  display/input path is therefore still open.
- Instruction gaps closed: LDAPR/TBI, ARMv8.2 vector `UDOT`/`SDOT`, and FP16
  `FNEG` (`4H`/`8H`) using the saved NEON state
  (`uc_mcontext->__ns.__v[...]`).
- Rendering/performance evidence:
  - `SoftFixture.app` renders a UIView through UIKit and writes a valid
    320x480 PNG (`SIMUWEB_SOFT_OK bytes=6367 wrote=1`).
  - `SoftLoopFixture.app` renders 900 distinct 160x240 UIKit frames into the
    SimFramebuffer ring over 30.0 s:
    `SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=126.7`
    (repeat run 133.7 ms); `scripts/verify-uikit-loop.py` passes all checks.
  - the official `fbring.py` reads the ring as
    `frame 900 160x240 stride 640`; `artifacts/simfb-latest.png` is the
    decoded latest frame.
- Caveat: this is a standalone software UIKit loop writing the
  SimFramebuffer ring, not a live SpringBoard/backboardd window; wiring the
  ring and input into the browser/offline asset path remains W4/W5.

### System services (December 3, later)

- launchd keeps `syslogd`, `backboardd`, `SpringBoard`, `runningboardd` and
  `configd_sim` alive and exec'd. `SimulatorHID` initializes its touchscreen,
  buttons and proximity services; backboardd creates the `1206x2622` simfb
  display and swapchain.
- Fixes: shared-cache libdyld TSD pair rewritten to
  `mrs tpidr_el0; ldr [tp,#0x168]`; HID framework directory (not binary) and
  iOS gamepad disabled; growable bump heap for libobjc; FrontBoardServices
  fatal stub at `0x1e2ab6440` returns instead of trapping; handlers are not
  reinstalled after a fatal signal.
- Remaining: pthreads created after startup never check in with dserver.
  mldr's `_elfcalls[0xc8]` returns -1 for them; reusing the main thread's fd
  (1023) still gets ECONNREFUSED and was removed. A `pthread_create` wrapper
  calling mldr's refresh (`[0xd0]`) gives fd 1021 for wrapped threads, but the
  later libdispatch/sim-host thread (69/71) still fails. Patching mldr's
  `__darling_thread_rpc_socket` to lazy-refresh caused ENOTSOCK -88 for every
  RPC and launchd abort; reverted. A common `__pthread_start` trampoline at
  `libsystem_pthread+0x62f8` now performs
  `dserver_rpc_checkin(tid, tid, 0, -1)` plus the socket refresh; check-in
  returns rc=0 for guest pthreads (0x37/0x39/0x3c/0x44/0x4b). The later
  sim-host/workqueue thread (68) bypasses this entry and still gets `-111`.
  A check-in-only trampoline at the common post-setup point
  `0x81e4` is stable and returns `rc=0` for many workqueue threads. The
  remaining `-111`s had two causes: (1) `dserver_rpc_checkin` masks arg0 with
  `& 1`, and passing `(tid, tid, ...)` marked odd tids as forked children; it
  now passes `(0, 0, 0, -1)`; (2) the extra `__pthread_start` check-in was
  redundant because mldr's `darling_thread_entry` already checks the thread
  in with `(fd, 0, 0, info, -1)`. Removing it makes the direct fixture wait
  in Mach without `interrupt_enter -111`.
- Staged loader works: only backboardd/syslogd + the loader at boot; at 30 s
  `/bin/launchctl load -w` starts cfprefsd (user + system), runningboardd,
  metalhostd, lsd, notifyd, logd, configd and SpringBoard. backboardd creates
  the display and swapchain first.
- Removing `LimitLoadToSessionType` is what lets the system-only jobs load
  through the user loader; `bootstrap system` hangs and `-S system` is
  ignored on iOS. All required services now run; only FSEvents/logd_helper
  lookups fail.
- A 15-minute boot shows one SpringBoard spawn, no exit, ~70% CPU the whole
  time; it reaches UIKitCore/WorkflowKit and the ICRIconLayer hook, then
  stalls with no host crash record. Zero `simfb: frame`.
- `__pthread_create` instrumentation showed the late threads come from
  libsystem_pthread itself and libdispatch. Wrapping every start routine was
  tried and reverted: it made the loader's launchctl exit with SIGTRAP.
- Workqueue tids reused the same TLS/fd (206/207 -> 0x3fc); giving each new
  tid its own socket yields distinct fds and rc=0, but the failing tid keeps
  changing (181/189/205/217) and is created on an uncovered path.
- Launching the fixture directly as a launchd job exits 78 (EX_CONFIG); it
  needs a real UI session.
- Re-verified: 900 distinct frames in 30.0 s (30 FPS), tap 119.6 ms (118.0-139.6 across runs),
  `hello-status=0`, Metal 91-pixel `requests=6 offline=0`.

## Browser W1 verification (December 3, 2026)

- `unkernel`'s web SDK (`public/unkernel/web.mjs` + `unkernel.wasm`) boots
  the Debian 13 EROFS image in headless Chromium with no network:
  `BROWSER_BOOT_PASS` after `uname -a; cat /etc/os-release`.
  Files: `public/unkernel-boot.html`, `test/browser-unkernel-boot.mjs`.
- A lazy HTTP 9p filesystem (`scripts/browser-fs-server.mjs`) mounts the
  358 MB workdir at `/work` and the 17 GB iOS runtime at `/runtime`
  (`public/unkernel-darling.html`). The guest sees both (`MOUNT_OK`) and
  served >83,000 file requests.
- Darling starts as root via passwordless `sudo`; mldr runs
  (`mldr: TSD slot offset = 0x168`). Blocker: the Darling prefix is in copy
  mode and does not expose host `/work`/`/runtime` inside its container, so
  `/bin/bash /work/run-hello-browser.sh` fails with ENOENT.
- Direct mldr also tried: `darlingserver` on a tmpfs prefix creates
  `/tmp/darling-prefix/.darlingserver.sock`, but mldr's check-in returns
  `-111`. Next: fix the manual dserver channel or the CLI container root.
- The browser 30 s frame/tap measurement is not run yet.

## Browser W5 acceptance (December 3, 2026)

- `public/unkernel-loop.html` boots Debian, mounts the 358 MB workdir at
  `/work` and the 17 GB iOS runtime at `/runtime` over a lazy HTTP 9p
  filesystem (`scripts/browser-fs-server.mjs`), and runs
  `/Volumes/SystemRoot/work/run-loop-simenv.sh` through Darling.
- The fixture prints and the browser verifies:
  `SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=142.6`;
  a real canvas click produced `[browser tap click->frame 168.8 ms]`; ring
  `SFBR 160x240 stride=640 seq=900`; canvas drawn and screenshotted.
- `scripts/verify-uikit-loop.py artifacts/browser-uikit-loop.log
  artifacts/browser-simfb.ring` passes every check.
- One-command reproduction: `SIMUWEB_RUNTIME_ROOT=<RuntimeRoot>
  bash scripts/run-browser-loop.sh` (or `npm run test:browser:all`).
- Artifacts: `artifacts/browser-uikit-loop.{log,png}`,
  `artifacts/browser-simfb.ring`.
- Caveats: standalone software UIKit loop (not live SpringBoard/backboardd);
  tap is the fixture's internal event-to-frame measurement. The 91-pixel
  Metal regression remains `requests=6 offline=0 CLEAR=91`.

- Live SpringBoard progress (December 3, later): agent-sim's darlingserver
  interrupt-stack patch was applied to the arm64 Darling fork and
  `darlingserver` was rebuilt. The native unkernel launchd boot now reaches
  `simfb: display 1 1206x2622`, creates the swapchain, starts `runningboardd`,
  `lsd` and `configd_sim`, and SpringBoard reaches the
  `IFConcreteImage ICRIconLayer` hook. No live `simfb: frame` yet. The next
  blocker is a shared libdispatch cold trap (`pc=0x1e675f214`) that kills
  `launchctl`, `configd_sim` and `metalhostd`; `launchd_sim` then aborts with
  SIGABRT. In Chromium the same boot reaches SpringBoard but backboardd has
  not created the display, pointing at the HTTP 9p filesystem rather than the
  dserver fix. Reproduction: `scripts/run-live-node.mjs` under Deno (JSPI),
  with `SIMUWEB_RUNTIME_ROOT` and a writable copy of the workdir.

- Live-path diagnosis (December 3, later): the shared libdispatch trap is a
  cold assertion ladder at `libdispatch+0x3b1c8/0x3b1f0/0x3b218/0x3b240`;
  `voucher_activity_create_with_data_2` calls five of them from
  `libdispatch+0x2b3dc..0x2b404`. The shim now checks the shared-cache bytes
  and NOPs only those five call sites (`MALLOCSHIM-DISPATCH-ASSERT-SKIP`), so
  `launchctl`, `configd_sim` and `metalhostd` no longer take SIGTRAP. A control
  run with the pre-patch darlingserver and pre-change shim still aborts, so
  that abort predates the fixes.
- `DSERVER_KEEP_STDIO=1` captures launchd's own output in
  `/root/.darling/private/var/log/dserver.log`. It shows `configd_sim`/`lsd`
  dying with SIGABRT (and later SIGSEGV in libswiftCore at
  `pc=0x1c1821770`, fault `0xc000000223f1ecf0`) while the launchd log reports
  `Bootstrap by launchctl ... failed (37: Operation already in progress)` for
  every staged plist. SpringBoard is therefore not spawned in some runs. The
  next experiment sets `SIMHOST_BOOTSTRAP_DONE=1` in
  `run-launchd-boot.sh`, which sends the host MIG 700 that ends the system
  domain's bootstrap mode.

- Bootstrap-done result (December 3, later): with
  `SIMHOST_BOOTSTRAP_DONE=1` the launchd log no longer reports
  `Operation already in progress`; `SpringBoard`, `lsd`, `configd_sim` and
  `runningboardd` all spawn, and SpringBoard gets past dyld into framework
  loading (`WorkflowKit`/`WeatherFoundation` duplicate-class warning). It
  still produces no live `simfb: frame`. The dserver log shows a repeating
  libswiftCore SIGSEGV in `runningboardd` at `pc=0x1c1821770`
  (`ldr x0,[x1,#0x10]` with a TBI-tagged `x1`). The shim now masks the tag in
  `tbi_emulate`, injects mallocshim last and re-installs its handlers from a
  late constructor, but dserver still logs the fault loop without the guest
  handler running, so the signal delivery path remains the open issue.

- Final live-path state (December 3): the guest's SIGSEGV handler never runs
  for the TBI fault, so the exact Swift metadata load
  (`ldr x0,[x1,#0x10]` at `libswiftCore+0x28e770`) is now emulated inside
  darlingserver's `Thread::processSignal` (mask `0x00ffffffffffffff`, read the
  value, write the destination register and `pc+4`, skip delivery). This drops
  the fault-loop count from dozens to a handful, creates the 1206x2622
  display, and leaves SpringBoard alive for the whole hold window. SpringBoard
  still does not finish its dyld/UIKit setup and writes no `simfb: frame`.
  `launchd_sim` also aborts with SIGABRT after roughly 3-4 minutes; running a
  `LIVE_HOLD` window after that shows SpringBoard alive but no frame. The
  abort predates today's fixes (the pre-patch control also aborts), and it is
  not reached through the guest `abort`/`raise` or dserver's SIGABRT delivery.
  Thus the live in-browser SpringBoard remains **experimental and unfinished**;
  the shipped browser fixture acceptance is unaffected and re-verified with
  the final binaries: `frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=94.0`,
  browser click 143.1 ms, `BROWSER_LOOP_PASS`; UI 900/30 FPS/tap 96.0 ms (latest);
  Metal `requests=6 offline=0 CLEAR=91`.

- Browser live-path worker milestone (December 3, later): the live page now
  runs the kernel in a **module Web Worker** (`worker: true`) and the
  standalone server sends COOP/COEP/CORP, so `crossOriginIsolated=true` and
  the worker's vsock transport is `shared`. Chromium then creates the
  `simfb: display 1 1206x2622` for the first time in the browser path. The
  HTTP 9p mount still moves about 0.7 GB in 180-240 s (the two dyld shared
  caches dominate), so SpringBoard does not finish before launchd dies; the
  ring stays the old fixture ring. Removing `_PanicOnCrash` from every staged
  plist did not stop the launchd SIGABRT (it died at 218.6 s), ruling out the
  panic-policy deadline. `npm run test:browser:live` reports
  `isolated/transport/cpus` and `/fs/stats` so this is measurable.

- 9p throughput measurement: a browser-side benchmark of the same
  `/fs/read` endpoint (`test/fsbench.mjs`) gets **159 MB/s sequential and
  489 MB/s with 32 parallel 1 MB reads**, so the HTTP server is not the
  bottleneck. The guest's 9p mount moves only about 4 MB/s, i.e. the cost is
  in the guest 9p/vsock round trips, not the host filesystem. The native Deno
  runner is kept single-CPU because Deno's node worker shim cannot run the
  kernel's SMP module worker; the browser page is the SMP path.

- 9p request size: raising the SDK's server cap (`MSIZE`) from 128 KB to
  1 MB did not change the guest's request pattern (the same 10.3 k reads for
  693 MB), so the guest kernel's 9p client/mount is the limiter, not the
  server. The 128 KB value is restored. A faster live browser path needs a
  different mount/transport (larger guest-side requests, virtio-fs, or a
  preloaded shared-cache image), not more server tuning.

- Verified TBI emulation and local cache disk (December 3, late):
  the earlier "emulation never ran" result was a **stale work copy**: the
  probe had cloned `darlingserver` before the rebuild. With a fresh copy the
  dserver log shows `TBI-IN fault=0xc...` followed by
  `TBI-OK pc=0x1c1821770 addr=0x222... insn=0xf9400820`, i.e. the Swift
  metadata load is emulated and the thread advances. The per-fault 30-line
  trace was itself a bottleneck, so the quiet build disables the verbose
  `DSERVER_TRACE_FAULTS` path by default. A 4 GB ext4 image containing the
  3.6 GB dyld shared cache is attached as `/dev/wdb`, mounted, and
  bind-mounted over `/runtime/System/Library/Caches/com.apple.dyld`
  (`EXT4-fs (wdb): mounted filesystem ... ro`). With that, a 135 s run leaves
  dserver.log empty of crashes and creates the display. SpringBoard still has
  not written a live `simfb: frame`; a post-launchd 10-minute hold is the
  current experiment (the earlier hold ran during the boot, not after
  launchd exited).

  Exact evidence from the fresh probe:
  `TBI-IN fault=0xc000000222290bb8` followed by
  `TBI-OK pc=0x1c1821770 addr=0x222290bb8 insn=0xf9400820`, and
  `EXT4-fs (wdb): mounted filesystem ... ro` at guest boot. The browser live
  page now also attaches the same cache image over HTTP
  (`disks: [{ kind: "http", url: "/cache.img" }]`) and runs 4 CPUs with a
  post-launchd hold; `public/cache.img` is a symlink to the 4 GB workdir
  image. The browser log confirms `smp: Brought up 1 node, 4 CPUs`, so the
  SMP worker path is real (the owner-side `vm.cpus` property still reports 1).

- Late-image libdispatch patch (December 3, late): the staged loader's
  `launchctl` still trapped at `libdispatch+...` because libdispatch loads
  after the shim's first patch pass. The shim now registers
  `_dyld_register_func_for_add_image` and re-applies the assert-skip to every
  image as it loads. In a fresh native boot, SpringBoard's own log then shows
  `MALLOCSHIM-DISPATCH-ASSERT-SKIP 0x5`, SpringBoard is alive (pid 223,
  27.7% CPU) and the loader no longer dies at `pc=0x1e675f214`. That run still
  missed the backboardd display (`display=0`), so the next run is the 4-CPU
  browser with the same fixed shim, cache disk and post-launchd hold.

- Pre-TBI control and SpringBoard-gated emulation (December 3, latest):
  the pre-TBI dserver (`darlingserver.interrupt`) with the new shim and cache
  disk restores backboardd's display:
  `simfb: display 1 1206x2622 (/Volumes/SystemRoot/work/simfb.ring)` +
  `swapchain 1206x2622 mode 2 display 1`. So the dserver-side TBI
  emulation was blocking backboardd's SimFramebuffer load. The dserver TBI
  block is now gated to processes whose `/proc/<pid>/cmdline` contains
  `SpringBoard`; backboardd falls back to the guest mallocshim handler. A
  fresh gated boot again logs the display. This is the current configuration
  for the first-frame run.

- Shared-cache binary patch and namespace finding (December 3, latest):
  the ext4 image now has the five libdispatch call sites NOPed and `ret` at
  the five assertion helper entries (`0x1e675f1a0/1c8/1f0/218/240`), verified
  in the guest: `dd ... | od` returns `d65f03c0` at the helper. The Linux
  namespace confirms `/runtime/System/Library/Caches/com.apple.dyld` is
  `/dev/wdb ext4`. launchctl still trapped at `pc=0x1e675f214`, proving it
  resolves the cache through Darling's own mount namespace, which did not see
  the Linux bind. `run-launchd-boot.sh` now repeats the ext4 mount/bind
  **inside `darling shell`** before starting launchd (`DARLING-CACHE` marker).
  The current run tests whether launchctl finally sees the patched cache.

- Loader experiments and fixture regression (December 3, final):
  `launchctl bootstrap user/0` hangs; one-`launchctl`-per-plist does not run;
  direct LaunchDaemons create the display but never spawn SpringBoard; an
  nsenter into launchd_sim's mldr namespace sees the patched cache
  (`d65f03c0`) but stalls launchd. The dyld image callback and late patch
  thread were tried to patch libdispatch in launchctl; they caused the fixture
  loop to fail (`LOOP NEVER STARTED`), so both were reverted. The fixture
  acceptance is re-verified with the restored shim:
  `frames=900 distinct=900 sec=30.0 fps=30.0 tap_ms=84.0`, browser click
  116.7 ms, `BROWSER_LOOP_PASS`. The live SpringBoard path remains unfinished:
  display creation and sometimes SpringBoard are reached, but no
  `simfb: frame`. The remaining blocker is Darling's launchctl/libdispatch
  loader plus SpringBoard's icon/Metal path, not the browser or the display.

- Namespace-targeted cache bind (December 3, latest): the corrected nsenter
  selects the actual `/Volumes/SystemRoot/runtime/sbin/launchd_sim` mldr PID
  (not simhost). Inside that namespace `/Volumes/SystemRoot` exists,
  `/Volumes/SystemRoot/runtime/System/Library/Caches/com.apple.dyld` is
  `/dev/wdb ext4`, and `dd` reads `d65f03c0` at the helper. With this bind,
  launchd survived to the 120 s timeout (`LAUNCHD_RC=137`, not 139),
  `metalhostd` reached `service state: exited` and was respawned, SpringBoard
  started (pid 330) — but its log still stops at the three mldr lines and the
  ring stays 471040. A 300 s iconservices run is testing whether SpringBoard
  gets past mldr/icon setup.

  The gated run (240 s) confirms the display (`simfb: display 1
  1206x2622`) and SpringBoard alive with three
  `MALLOCSHIM-DISPATCH-ASSERT-SKIP 0x5` lines; SpringBoard then reaches
  `simshim: hooked IFConcreteImage ICRIconLayer` and stops. That is the icon
  rendering path, so `com.apple.iconservices.iconservicesagent` was added to
  the staged loader before SpringBoard. The next run tests whether SpringBoard
  gets past `ICRIconLayer`.

## Browser UIKit app view

The React app has a `Browser UIKit` view (`/?view=browser`) that embeds the
runtime page through the Vite `/fs` middleware and shows a device canvas,
Boot/Run/Tap controls, metrics, and logs. Run with
`SIMUWEB_RUNTIME_ROOT=<RuntimeRoot> npm run dev` and open
`http://localhost:5173/?view=browser`. The view runs 900 frames at 30 FPS and
reports a 104.3 ms tap; the verified browser-click measurement remains
`npm run test:browser:all`. For production: `npm run build`, then
`SIMUWEB_RUNTIME_ROOT=<RuntimeRoot> npm run browser:serve` and open
`http://localhost:5180/?view=browser` (built-app test: 900 frames, 30 FPS,
tap 124.9 ms).

## Milestones

| Milestone | Deliverable | Acceptance |
| --- | --- | --- |
| W0 | Darling arm64 on an accelerated arm64 Linux VM | `dyld_sim` loads the iOS 27.2 runtime and the fixture app draws |
| W1 | Rebuild `qemu-system-aarch64` WASM with `virt`, virtio-blk/pci and a display device | The Stage 1 Buildroot guest still boots; a Debian ARM64 cloud image boots to a serial shell in the WASM engine |
| W2 | ARM64 Darling in the WASM guest | `darling shell` runs `uname`, `bash` and a native arm64 Mach-O in the emulated guest |
| W3 | x86Sim host shims for ARM64 | `simshim`, `simhost`, `simfb`, `simhid`, `openurl`, `darlingserver` build for aarch64 and start a device |
| W4 | Browser display and input | The device framebuffer reaches the canvas; a browser tap reaches the app; all offline |
| W5 | Benchmark — **DONE** | Browser harness: 900 distinct frames/30.0 s (30 FPS), tap 142.6-225.4 ms internal / 168.8-240.6 ms browser click; verifier passes; Metal 91 intact |

W0 is the go/no-go gate. W1 is a bounded verification of the existing engine.
W2 is the main porting risk. W3 and W4 reuse the t8030 display/touch work. W5
is the acceptance run.

## Immediate next step (complete)

The unkernel web-SDK route shipped instead of the QEMU-WASM route:

1. Build the x86Sim Darling fork natively on aarch64 — done (native W0).
2. W1: boot Debian in the browser — done (`BROWSER_BOOT_PASS`).
3. W2/W4: mount the 358 MB workdir and 17 GB iOS runtime over a lazy HTTP 9p
   filesystem, run Darling, and draw the SFBR ring on a canvas — done.
4. W5: the browser harness measures 900 distinct frames/30.0 s (30 FPS) and
   tap 142.6-225.4 ms internal / 168.8-240.6 ms browser click; `scripts/verify-uikit-loop.py` passes on the browser
   artifacts.

Keep the 91-pixel VKMTL fixture as a regression. Do not delete the v86 images,
scripts or results: they document the transport work and remain reproducible.

## Risks

- **TCG speed.** AArch64-to-WASM TCG is the one remaining translator. If the
  simulator boot is still too slow, the next lever is a checkpoint, not a new
  emulator.
- **Darling ARM64 maturity.** Upstream ARM64 support is new. x86Sim's fork is
  based on an older, x86-64-only tree and must be rebased.
- **x86Sim x86-64 assumptions.** `arm64host`, the JIT-cache settings and the
  `a64-penv` AOT path assume Dynarmic. On ARM64 these are unused and must be
  bypassed, not ported.
- **Disk.** The workspace is at about 98% disk use. Use APFS clones and the
  existing images; do not create new multi-GB base images without checking
  `df -h`.

## Real SpringBoard frame (December 14–15, 2026)

The live path now has a verified real SpringBoard present, in minimal-scene
mode:

- `artifacts/real-springboard-ring.sfbr` — SFBR v2 1206×2622 stride 4864,
  4 slots, 51,023,872 bytes, seq=106.
- `artifacts/real-springboard-frame.png` — 1206×2622, byte-identical when
  regenerated from the ring; real SpringBoard 720×720 px animated window on
  black.
- Backboardd `simfb: frame 1 1206x2622 (display 1)`; 9p ring mirroring works
  (SimFramebuffer anonymous ring + pwrite mirror).

Minimal-scene mode skips `_finalizeStartupAfterScenesDidConnect:` and
`-[SpringBoard _initializeDeferredItems]`, so the Home Screen and icons are not
built. Full Home Screen is still blocked by the iconservicesagent SIGILL + icon
exception loop. The Dec 15 full-stack run (`run-208`; MTLCompilerService
staged, LaunchServices DB on tmpfs, 90 min, `MTLVK_IDLE_EXIT=7200`) tests
whether the LaunchServices rebuild scan finishes and lets the full Home Screen
commit. Run-207 had mtlvk exit after its default 120 s idle timeout, before
SpringBoard starts at 600 s; the harness now overrides that timeout.

## Full-stack LaunchServices blocker (December 15, 2026)

The full-stack SpringBoard run now reaches `applicationDidFinishLaunching` but
stops on `NSInternalInconsistencyException: Got nil for _systemAppInfo.`
because every `LSApplicationProxy` lookup returns `bundleURL = (nil)`. The
work tree's `device-a64/data/var/db/lsd` was empty; the skip-seed helper
(`ls-skip-seed`/`ls-serverdb`) forces lsd past seeding without populating the
client working store. An honest run with a genuine booted iPhone 17 simulator
store in the system LaunchServices domain makes lsd complete seeding and write
the normal 4,120,576/4,118,432-byte store pair on tmpfs. Run-210c tests
SpringBoard starting after seeding completes (loader interval 600 s) and
captures the seeded store to `lsdb-captured/` for reuse.

## Native CoreSimulator seed + honest lsd seeding (December 15)

A temporary native CoreSimulator iPhone 17 device (iOS 27.2) booted in ~25 s
and produced a post-boot LaunchServices store (`seedstore-native2`, 8.65 MB +
8.45 MB). The temp device was deleted. On the Darling honest path (run-210g),
lsd scans 180 bundles with `SIMUWEB-ICL-T ... ok=1` and then localizes appex
resources; SpringBoard waits on the normal `gSessionLock` (`0x22e452f70`).
`SIMUWEB_CSSTORE_LOG` must stay off because its `isSeeded` probe throws on
Darling. Run-210h tests skip-seed + `ls-serverdb2` with the native store.

## Darling-native seeded store and post-LS entry (December 15)

Hiding `.appex` parent directories in the guest before launchd_sim starts
(run-210n) lets honest lsd seeding finish in ~5 minutes with 180 app bundles.
The resulting Darling-native seeded store (5.8 MB/5.77 MB) is accepted by lsd
with 1 notification and 0 scan (run-210o). SpringBoard resolves real
LaunchServices proxies (`SpringBoard.app`, `MobileSafari.app`,
`Preferences.app`) and passes `_systemAppInfo`. The next crash,
`shim_csg` logging with `container_error_get_type(7)`, is fixed by guarding
`container_error_*` with `page_mapped(e)`. Run-210p continues with the fixed
mallocshim.


## December 15 evening: display link, SIGALRM deadlock, allocator recycle and MTLSim

- `SimuDisplayLink` now implements `preferredFrameRateRange` and
  `highFrameRateRequirement` (`port/displaylink/displaylink.m` rebuilt into
  seed), fixing SpringBoardUIServices `SBUIPreciseClockTimer` ticks.
- Removed the forced `SIMUWEB_STALLSAMPLE=1` for SpringBoard and stopped
  `alarm_handler` from calling `getenv`; that signal-context `getenv` deadlocked
  on libSystem's environment lock during SpringBoard startup.
- Size-class malloc recycling was implemented and measured in SpringBoard
  (68–85% reuse at 1–2M allocations) but made appprotectiond grow past 2 GB;
  recycling is now opt-in (`SIMUWEB_MALLOC_RECYCLE=1`) and off in the seed.
  The stale LS seeded store, fixed mallocshim (`LDAR` in `in_heap`, self-LDAPR
  patch, `page_mapped` guard) and MTLSimDriver `xpc_dictionary_set_mach_send`
  port=0 guard are in `.simuweb-x86/unkernel/`.
- `SIMUWEB_NSXPC_NIL` proxy stubbing broke AppProtection Swift callers (nil
  proxy or nil `getConfiguration:` reply caused traps); key cleared so the
  real appprotectiond path runs with recycle off.
- Run-210y (`/tmp/opencode/simuweb-ls.25`) is the current isolated full-stack
  run waiting on Home Screen / first real `simfb: frame`.


## Late evening: MTLSimDriver late-load patch and RenderBox NSBundle fallback

- The MTLSimDriver `newSharedEventWithMachPort:` block at 0x6c84
  tail-branches to the `xpc_dictionary_set_mach_send` stub at 0x6c98,
  preserving LR=`dispatchOperationWihReply+0x90`. With port 0, Darling's
  libxpc reaches `_xpc_release(NULL)` at `0x1c0109540`. GOT-only patches were
  overwritten by late dyld binding, so new7–new9 patch both branch sites
  (0x6a10 and 0x6c98) to a nearby RWX trampoline loading
  `shim_xpc_set_mach_send`. `MALLOCSHIM-MTLSIM-SEEN/CODEPATCH/GUARDSPAWN`
  are now observed in SpringBoard.
- New10 adds a `dlopen` interposer (patch MTLSimDriver immediately when
  dlopen returns), a 250 us incremental image poll, and stub-first image
  detection. New11 additionally hooks NSBundle metallib lookups to log
  `MALLOCSHIM-NSB-PATH/URL` and swap `/runtime` ↔
  `/Volumes/SystemRoot/runtime` prefixes when RenderBox's `default.metallib`
  lookup is nil/missing.
- Run-210af (`/tmp/opencode/simuweb-ls.30`, `run-210af-nsb.sh`, host PID
  49368) is the fresh full-stack run with new11 (md5
  `122f677374a0910bc61423e6d1344c4b`); in flight at 23:02 UTC waiting on
  boot → lsd → SpringBoard → iconservicesagent → Home Screen frame/ring.


## December 16: xpc_release guard, iosurfaced, and NSBundle hook hardening

- The MTLSimDriver icon crash was actually other dispatchOperation blocks
  tail-calling `_xpc_release(NULL)` (GOT 0x45900); shared new10 adds a
  `shim_xpc_release` interpose + GOT 0x45900 patch/guard. Run-229 survived
  Metal startup (`MALLOCSHIM-XPC-RELEASE-NULL`).
- Cross-process IOSurfaces: run-230 adds `com.x86sim.iosurfaced` to work tree
  `.19` staged daemons/loaduser and removes `IOSURFACE_REMOTE_EMULATED` from
  sim.env/launchd bootstrap so metalhostd can validate/import surfaces. At
  00:03 UTC iosurfaced is serving surfaces, metalhostd has no validation
  exceptions, and iconservicesagent stays alive through RenderBox FP16
  emulation; Spotlight app launch observed, no simfb.ring frame yet.
- NSBundle hook hardening: safe NSURL/NSString conversion; do not force
  default.metallib for optional `archive.metallib` lookups (caused RenderBox
  MTLLoader "Target device architecture is nil" assert). New14
  (`06d5f182707c08f2ad56603bb0277a86`) merges xpc_release guard, 250us MTLSim
  poll, dlopen interposer and safe metallib logging. Run-210ah
  (`/tmp/opencode/simuweb-ls.30`, host PID 52854) applies the iosurfaced
  changes to work tree `.30` and is in flight at 00:03 UTC.


## December 16 00:53: MTLCompilerService registration and Metal overlay

- `Metal.framework/Metal` is cache-only on disk in the iOS 27.2 sim runtime,
  so launchd_sim does not register `com.apple.MTLCompilerService`; render
  pipeline compilation fails with connection invalid (run-231/full.20, 63+
  failfast). A tmpfs bind mount before launchd_sim was not inherited into the
  launchd_sim mount namespace.
- Our isolated runner live-node-a.mjs now intercepts the exact runtime path
  `/System/Library/Frameworks/Metal.framework/Metal` in its nodeFs `/runtime`
  mount and serves `/tmp/opencode/metal-host/Metal` (extracted 4,027,112 B
  arm64 dylib). Verified from guest before SpringBoard: file exists, feeds
  `cf fa ed fe`, under `/runtime`. Run-210ai (`.30`, new14, iosurfaced,
  `cache-ls210ai.img`, host PID 61921) is booting to test MTLCompilerService
  registration and Home Screen frames.
- New14 run-210ah reached didFinish/DL-CALL with MTLSIM-SEEN/CODEPATCH and 0
  exceptions; appprotectiond auto-kill threshold corrected from 170k to 300k
  pages after it killed appprotectiond mid-sync call.


## December 16 01:34: failfast must exempt lazily spawned MTLCompilerService

- With the nodeFs Metal overlay, launchd_sim logs `Service stub initialized ...`
  and `initialized endpoint after lookup` for com.apple.MTLCompilerService, but
  lookups still return `error=3 No such process` and no xpcproxy spawn occurs.
- Our `SIMUWEB_XPC_FAILFAST` path called `bootstrap_look_up` in
  `xpc_service_missing` before sending; for a multiple-instance XPC service
  this consumes/creates the launchd stub and returning connection-invalid
  prevented the real send that spawns MTLCompilerService.
- New15 (`7face43195d22da872510e4f0c0cdb04`, 139,896 B) exempts
  `com.apple.MTLCompilerService` from sync/async failfast via
  `xpc_failfast_allowed()`. Persistent nodeFs Metal overlay restored in
  live-node-a.mjs (window experiment made later Metal lookups fail).
  Run-210ak (`.30`, `run-210ak-mtlfix.sh`, host PID 66054,
  `cache-ls210ak.img`) booting at 01:34 UTC with overlay + new15 + iosurfaced.


## December 16 02:12: first full-stack SpringBoard frame; watchdog/pump experiment

- Full.22 (run-233 with new15 + Metal nodeFs overlay + iosurfaced + XPC
  failfast exemption) spawned MTLCompilerService XPC instances, completed
  iconservicesagent RenderBox/IconRendering metallib loading, and produced
  `simfb: frame 1 1206x2622 (display 1)` with ring seq=3
  (`verify-live-frame.sh` PASS). The frame is black because llvmpipe takes
  2.4-9.2 s per frame while SimFramebuffer's watchdog copies after 1 s.
- Run-210al (`.30`, runner-ds, host PID 67685) tests a private SimFramebuffer
  with a 20 s GPU-present watchdog and a SpringBoard full-Home commit pump
  (private skip-orb-prewarm.dylib toggling a tiny overlay every 500 ms) so GPU
  completed frames publish nonblack and the ring advances.
