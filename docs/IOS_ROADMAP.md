# iOS on QEMU/WASM — port plan

The browser's default Stage 1 path boots AArch64 Linux. The iOS target is iPhone12,1 (N104,
t8030/A13) on iOS 26.6.2 (23G90). Native QEMU and the memory64 browser build have both
rendered the real PreBoard upgrade screen. A one-finger browser swipe now advances
to Enter Passcode. Multi-finger gestures and persistent browser writes remain
future work. The original iOS 14 research plan below is background for that port.

### Browser touch checkpoint — November 11, 2026

The `memory64=fast&touch=7&icount=2&jitThreshold=64` profile registers the SPI
digitizer with the 23G90 driver, sends its modern binary-path reports and maps
contacts into the kernel's C1FC2,3 calibrated surface. A genuine browser drag from
the bottom edge reached PreBoard's gesture states 1 and 3, then rendered
[Enter Passcode](../artifacts/ios26-browser/run48-touch-calibration/after-swipe-passcode.png).
The [before frame](../artifacts/ios26-browser/run48-touch-calibration/before-swipe.png),
traces and runtime hashes are preserved in that run's directory. The normal iOS
launcher and experiment link select this profile. Only single-finger input is
implemented. Passcode authentication and SpringBoard's home screen are unverified.

### Native 23G90 checkpoint

- `qmon46` completed `MKB_INIT` and `UMD_INIT` in a normal NAND boot. The
  [early boot preparation script](../scripts/prepare-ios26-earlyboot.py) generates the
  build-specific keybagd, trustcache and device tree changes for an experimental clone.
- `qmon54` initialized IOMFB and the scaler using the t8030 display devices ported from
  [Inferno's iOS branch](https://github.com/MakrSas/Inferno/tree/ios). To enable this path, set
  `T8030_DISPLAY=1` and `KPF_SKIP_DISPLAY_PIPELINE=0` with the native NAND launcher.
- `qmon58` reached SpringBoard with the shared dyld cache and the stock per-process memory
  limit. Its `nvme-userspace.img` clone carries corrected dyld cache ownership and a
  watchdogd early exit to get past an assertion that caused launchd to panic the guest.
  The matching trustcache is `094-95954-090.dmg.aea.trustcache.userspace` and the device
  tree is `DeviceTree.no-e-apfs.dtb` in the local firmware extract.
- `qmon63` reached both SpringBoard and `backboardd` on `nvme-renderer.img`. The clone
  contains a version-1 persona manifest, the 23G90 software-rendering patches from
  [Inferno's filesystem patcher](https://git.chefkiss.dev/AppleHax/InfernoFSPatcher), and
  a re-signed `backboardd` that omits the container lookups that blocked exec. The matching
  trustcache ends in `.renderer`.
- `qmon65` started both `cfprefsd` services with the `.prefs` trustcache and `nvme-prefs.img`.
  SpringBoard read preferences and reached RunningBoard before a dyld allocation failure.
- `qmon67` corrected SPRR bank selection for TTBR0 kernel accesses. Dyld's protected-stack
  allocation now succeeds, SpringBoard and backboardd remain alive, and `IOMFB_FDR_Loader`
  opens the primary framebuffer and exits successfully. Backboardd waits in AppleKeyStore
  while initializing its HID session. SpringBoard waits for backboardd's screen information.
- `KPF_AKS_UNAVAILABLE=1` tests a 23G90 AppleKeyStore user-client `start()` failure when SEP
  is absent. This avoids waiting for the provider's workloop and lets callers handle the
  failed `IOServiceOpen`. This experimental patch is opt-in.
- `qmon69` uses `nvme-containers.img` with the stock signed backboardd restored. Its full
  entitlements allow window-server initialization and primary-display discovery. Launch
  Services completed its application and extension scan and saved the database. PreBoard
  reached its UIKit event loop. SpringBoard waits for data migration during shell check-in.
  The `.prefs` trustcache still applies to this clone.
- With `T8030_DISPLAY=1`, the SMC model exposes the side button on F5, volume up/down on
  F4/F3 and the ringer switch on F2. The notification payload follows Inferno's SMC button
  protocol. `qmon70` tests this input path on `nvme-wake.img`, cloned after the database scan.
- `qmon71` used the graphics boot handoff and produced an 828 by 1792 software-rendered
  IOSurface. Its pixels were white, and the full-size layer and final framebuffer submission
  returned success. The emulated panel stayed black because no pixel pipe was enabled.
- `qmon73` adds frame-timing register readback at `0x48024` and `0x4802c`–`0x48038`.
  The driver's current-mode query now succeeds and records the correct dimensions. Its next
  power transition waits for the missing `function-lcd_enable` service while holding the
  display workloop. WindowServer then waits in `IOMobileFramebufferGetDigitalOutState`.
- `qmon74` tests `nvme-panel-power.img` with `DeviceTree.no-lcd-notify.dtb`, which omits
  that unavailable LCD notification. This experiment has not yet verified scanout.
- `qmon75` implements timing-generator start/stop acknowledgement: status bit 30 follows
  enable bit 31. This clears the driver's second timing wait. Scanout still fails because
  the MIPI video interface has no Pinot callback to mark its link ready, and the PCC M3
  processor fails its memory-programming power transition.
- `qmon76` tests `KPF_EMULATED_PANEL=1` with `iomfb_vistub=1 iomfb_pcc_disable=1`.
  This opt-in patch allows those two existing driver boot arguments on the retail kernel,
  using its video-interface adapter and disabling PCC postprocessing. It does not change
  the chip target or enable the global internal-boot-argument gate. After an F5 wake,
  the real pixel pipe programs control `0x80070001`, format `0x057c8000`, DMA address
  `0x00fb8000`, stride 3328, and source/destination dimensions 828 by 1792. The native
  panel displays PreBoard's **“Swipe up to upgrade”** screen. The captured frame is
  [saved here](../artifacts/ios26-native/qmon76-swipe-up-to-upgrade.png). This reaches
  the native userspace/display checkpoint; SpringBoard's home screen is not yet verified.

Native debugging must attach both A13 CPU clusters, exposed as GDB processes 1 and 2,
and detach both when finished. TCG already installs breakpoints on every CPU; wrapping
that operation in another CPU loop created duplicate breakpoints and has been removed.
The frontend build and all 13 Stage 1 Linux browser smoke checks passed after the timing change.

The browser port can now follow this native path. Initial boot still reports a failed M3
power transition; a later side-button wake brings the panel on and completes real scanout.
The serial and process traces are in the local firmware extract. The display skip remains
the native launcher's default, and Stage 1 Linux remains the browser default.

### Verified browser 23G90 checkpoint

On November 9, 2026, the browser rendered the real **“Swipe up to upgrade”** screen.
The [framebuffer](../artifacts/ios26-browser/run40-memory64-simd-fixed-detached/first-visible-frame.png)
and [full browser screenshot](../artifacts/ios26-browser/run40-memory64-simd-fixed-detached/browser-checkpoint.png)
were visually verified. The same evidence directory contains the boot log, runtime hashes,
browser environment, renderer state and positive text rectangle `(226, 1639, 376, 89)`,
matching native QEMU.

The verified profile uses 4 GiB guest RAM, six A13 vCPUs, single-thread TCG with a
1 GiB translation cache, instruction-clock shift 2 and JIT threshold 64. Its memory64
runtime uses Emscripten 7.0.0 and the ported 64-bit custom JIT. The full boot used the
diagnostic build with tracing disabled; the app's cached runtime has byte-identical
WASM and ES-module files and the same boot settings. Linux remains functional and default.
Reproduction commands are in [IOS_BOOT.md](IOS_BOOT.md).

The final display blocker was a scalar SIMD comparison loop stepping eight bytes
between four-byte lanes. That left the second comparison mask stale and inverted
the compositor's Y coordinate. The corrected loop passes the exact compositor
transform with 16 KB pages in interpreter/JIT and low/high memory configurations;
the archived old runtime fails. The verified full boot took about 83 minutes on
this Mac. The test browser and temporary sleep assertion were closed after capture.

### Faster browser boot

On November 10, 2026, the `fast` memory64 profile rendered the same real upgrade
screen in **36 minutes 53 seconds**, compared with about 83 minutes previously.
The [framebuffer](../artifacts/ios26-browser/run41-fast-native-helpers/first-visible-frame.png),
[browser screenshot](../artifacts/ios26-browser/run41-fast-native-helpers/browser-checkpoint.png)
and recorded milestones are archived with the exact runtime hashes and source.
Early boot completed at 6:16, backboardd started at 12:30 and PreBoard at 28:14.
The baseline was headless and the faster run used a visible browser on the same
Mac; the roughly 56% reduction is an observed result, not a timing guarantee.

The faster build replaces generic interpreted helper calls with typed C/WASM
adapters and reduces module-cache copying, parsing and execution-instance churn.
The active-instance budget increases from 15,000 to 60,000. It retains the verified
4 GiB RAM, six A13 CPUs, single-thread TCG, instruction-clock shift 2, JIT threshold
64 and guest patches. The compositor text rectangle remains `(226, 1639, 376, 89)`.
No guest initialization counters or timeout loops were shortened. The app's iOS
link and detached launcher select `fast` with the verified `touch=7` profile;
Linux remains functional and default. Persistent disk writes, multi-finger gestures
and the SpringBoard home screen remain future work.

### Browser bring-up history

The observations below record earlier profiles and failures; the verified memory64
checkpoint above supersedes their pending-display status.

`scripts/build-ios-wasm.sh` rebuilds the ported local source and copies its runtime to
`public/ios-qemu/`, separate from the default Linux assets. The experimental page is
`/ios/index.html`. It accepts local firmware files and a prepared NAND image, reads
disk blocks on demand, and writes to an in-memory overlay for that browser session.
No firmware or NAND contents are included in the frontend bundle.

The wasm32 profile currently uses 2 GiB of guest RAM plus separate backing for the
firmware's original device carveout addresses. The 3 and 2.5 GiB browser experiments
exhausted the 4 GiB heap during device initialization. Native QEMU still defaults to 4 GiB.
`qmon78` validated the browser's 2 GiB guest profile natively: all four APFS volumes
mounted, early boot completed, and a side-button wake displayed the same real
**“Swipe up to upgrade”** screen. Its [capture](../artifacts/ios26-native/qmon78-2g.png)
confirms that the reduced guest memory does not prevent this checkpoint.
Arm64 boot argument fields now have fixed 64-bit widths and
compile-time ABI checks, including when QEMU itself uses 32-bit pointers.

The new WASM display listener copies QEMU's real framebuffer to shared RGBA memory
and accepts side/volume button events. The memory64 touch profile additionally
replays single-finger browser input through the SPI digitizer. Persistent browser
disk writes and multi-finger gestures are not implemented yet.

Browser allocation now bypasses musl's `mmap` size limit for anonymous RAM. The
WASM build also removes GLib callback arity casts that trap during mailbox/device-tree
initialization. `bash scripts/test-wasm-glib.sh` checks destructors, list insertion/sort,
array sorting and tree callbacks in an actual WASM module. That test and all 13 default
Stage 1 Linux browser smoke checks passed on November 7.

The browser now reaches the arm64 kernel entry. Bring-up has corrected typed CPU reset
callbacks, initialized the WASM translator for single-thread TCG, and refreshed its CPU
context when switching among the six vCPUs. The next observed failure was libffi's JS
marshaller using signed shifts for pointers above 2 GiB. The unsigned-address fix passes
`bash scripts/test-wasm-ffi.sh`, which places its call interface, arguments and result
above that boundary in a real WASM module.

The browser reaches the NVMe driver and selects GPT partition 1 as its root device.
Initial APFS checkpoint reads reported invalid headers. The frozen source image
boots correctly in the native 2 GiB guest. `bash scripts/build-wasm-storage-test.sh`
followed by `node test/ios-storage.mjs` validates browser C `pread` at offsets above
4 GiB and in the APFS checkpoint area, using buffers above the 2 GiB host-address
boundary and the same local-file adapter. Those reads, overlay write/readback and
`fsync` with Asyncify enabled pass. WORKERFS children now carry their root's mount
reference, which the Asyncify flush implementation needs even for an in-memory disk.
The initial 32 traced NVMe DMA reads also match the source image. Five failed APFS
headers exactly matched source bytes at the requested offsets truncated to 32 bits.
The NVMe block-to-byte and metadata conversions returned `size_t`, truncating disk
positions above 4 GiB on wasm32. They now return `uint64_t`.
`bash scripts/test-wasm-nvme.sh` exercises the real header's conversions in WASM,
including the failing checkpoint address and metadata offsets; it passes.
The corrected guest mounted System, then exposed a WASM JIT carry bug while cancelling
a display timer. The backend used 64-bit limbs for `add2_i32` and `sub2_i32`, so an
overflow at bit 32 did not produce the expected carry. Those operations now pack and
split 32-bit limbs correctly. `bash scripts/build-wasm-carry-test.sh` followed by
`node test/wasm-carry.mjs` passes an isolated AArch64 guest that repeatedly executes
the kernel's index-validation sequence past the JIT compilation threshold, together
with 32/64-bit carry-in, borrow and overlapping-register cases.
The next stop was the interpreter treating an unconditional branch with zero relative
displacement as a null target. That null sentinel belongs only to `exit_tb`; the branch
decoder now retains the next-instruction target. The same browser regression also runs
synthetic TCI bytecode through the actual interpreter and verifies this case.
With these fixes, the browser starts launchd and mounts System, Preboot, Data and
Update. It reaches `MSUEarlyBootTask`, then the normal clock hits a five-second NVMe
request timeout. The instruction-clock profile is being tested; it also avoids an
observed early PMGR timeout in the slower interpreter control run.
`T8030_EXTENDED_NVME_TIMEOUT=1` sets the stock
driver's four-byte `/chosen/extended-nvme-timeout` flag, without patching its panic
or changing command completions. The normal-clock browser run with this flag completed
`MKB_INIT` and reported **Early boot complete**. The browser now enables it by default;
`?standardNvmeTimeout` restores the original timeout for debugging. Native use remains
opt-in through the environment variable.
At this stage, rendered iOS pixels in the browser were still unverified.

Cold startup is also being profiled. `SIMUWEB_WASM_JIT_THRESHOLD` selects how many
executions precede compilation of a block (default 1500); `?jitThreshold=64` selects
earlier compilation on the experiment page. A helper-heavy AArch64 cold-code benchmark
measured a 1.79× speedup at 64, and the carry/branch regression passed with
that threshold. The full iOS experiment at 64 lingered at `fsck`, so complete-boot
validation returned to the default 1500 threshold; the microbenchmark result is not
evidence of a faster iOS boot.

The JIT cache no longer waits for `FinalizationRegistry` callbacks before allowing
more compilation. Its budget now counts function-table entries that remain rooted;
retiring entries releases that budget immediately. This avoids depending on JavaScript
garbage-collection scheduling for compilation progress. A real AArch64 regression
revisits retired blocks, wraps the 15,000-slot metadata ring, and completes 19,200
compilations while keeping a test budget of 64 entries. Carry and TCI branch regressions
also pass with this change. This cache policy is included in the verified memory64 profile.

The normal-clock run with earlier compilation reached backboardd and PreBoard,
but its display remained black. RunningBoard killed UI services for exceeding
wall-clock launch deadlines, and the kernel later panicked while synchronizing
the debugger across CPUs. An instruction-clock profile is being tested next.
`node test/wasm-icount.mjs` verifies that a real AArch64 workload reports identical
instruction-based elapsed time under TCI and JIT execution. Physical display
register reads are now available through the same bounded diagnostic bridge;
the controller version at physical `0x230046020` correctly reads `0x70045`.

---

## 1. What already works

- QEMU system emulation compiled to WebAssembly (`qemu-system-aarch64`).
- Threaded TCG (MTTCG) with 4 vCPUs.
- A Raspberry Pi 3B+ (`raspi3ap`) machine booting a Buildroot/BusyBox AArch64 userland.
- Serial console bridged to xterm.js through `xterm-pty` inside the browser.
- Cross-origin isolation (COOP/COEP) with a service-worker fallback for static hosts.
- A device shell that will host the iOS framebuffer and touch input later.

This proves the runtime, memory model, worker threading, and UI integration. It says nothing
about whether iOS itself will boot.

## 2. Why iOS is a different problem

iOS does not boot on QEMU's `virt` machine. It expects an Apple SoC with a specific device tree
and a long list of Apple peripherals. The public work that gets closest is
[`TrungNguyen1909/qemu-t8030`](https://github.com/TrungNguyen1909/qemu-t8030) (iPhone 11 / A13)
and its descendant [`ChefKissInc/QEMUAppleSilicon`](https://github.com/ChefKissInc/QEMUAppleSilicon).
[eShard's write-up](https://www.eshard.com/blog/emulating-ios-14-with-qemu) documents the
kernel/userspace patches needed to reach SpringBoard.

The blockers are independent:

| Area | Current WASM build | iOS needs |
| --- | --- | --- |
| Machine | `virt`, `raspi*` | `t8030` (A13, Apple DTB) |
| Display | serial pty only | IOMFB surface → browser canvas |
| Storage | 25 MB packed rootfs | multi-GB restored IPSW image |
| Input | serial keyboard | IOHID/SPI multitouch digitizer |
| CPU features | baseline AArch64 | PAC, AMX workarounds, Apple exceptions |
| Firmware | open Buildroot image | Apple IPSW, restored offline |

## 3. Target architecture

```
┌──────────────────────────── Browser tab ────────────────────────────┐
│  React UI                                                           │
│   ├── device shell + canvas  ◀── SharedArrayBuffer framebuffer      │
│   ├── xterm.js serial console ◀── xterm-pty                         │
│   └── touch / keyboard ──────────┐                                  │
│                                  │ postMessage                      │
│  Web Worker                      │                                  │
│   └── QEMU/WASM (t8030 machine) ─┴── TCG vCPU threads               │
│         ├── IOMFB display device                                    │
│         ├── SPI multitouch stub                                     │
│         ├── USB / companion hooks (restore only, offline)           │
│         └── raw disk image (OPFS or range-fetched)                  │
└─────────────────────────────────────────────────────────────────────┘
```

Two rules keep this tractable:

1. **Restore offline.** Do not try to implement the USB restore protocol in the browser. Produce a
   bootable raw disk image on a Linux host with the companion QEMU, then load that image.
2. **Keep the display path dumb.** QEMU writes ARGB pixels into shared memory; the UI only blits
   dirty rectangles. No Metal, no GL, no GPU emulation.

## 4. Workstream A — port the t8030 machine to WASM

The t8030 fork is based on QEMU 8.2.1. The qemu-wasm tree tracks a much newer QEMU and adds a
WebAssembly TCG backend plus Emscripten host glue. There are two viable strategies:

### A1. Backport WASM support into t8030 (recommended first attempt)

- Start from `TrungNguyen1909/qemu-t8030` at its QEMU 8.2.1 base.
- Bring over `tcg/wasm32/`, the wasm host build glue, and the Emscripten configure changes from
  `ktock/qemu-wasm`.
- Adapt the backend to the 8.2 TCG IR. Expect API drift in:
  - `TCGOp` construction and `tcg_gen_*` helpers,
  - register allocation / constraint sets,
  - `tcg_out_*` call signatures,
  - `TCG_TARGET_*` macros,
  - `cpu_exec` / TB linking.
- Build single-threaded first (`-smp 1`, no MTTCG). Add MTTCG only after the guest reaches a
  shell.
- Keep the serial console working before touching display.

Acceptance: `-M t8030` starts, the kernel decompresses, and serial output appears in the browser.

### A2. Forward-port t8030 devices into the wasm tree

Move `hw/arm/t8030.c`, the Apple device models, and the target/arm changes into the newer tree.
This is cleaner long-term but the device code touches QEMU internals that changed between 8.2 and
the current tree. It is usually more conflicts than A1.

### Build shape

```bash
emconfigure ./configure \
  --static --target-list=aarch64-softmmu --cpu=wasm32 --cross-prefix= \
  --without-default-features --enable-system --with-coroutine=fiber \
  --extra-cflags="$EXTRA_CFLAGS" --extra-ldflags="-sEXPORTED_RUNTIME_METHODS=..." \
  --enable-tcg --disable-tcg-interpreter
emmake make -j"$(nproc)" qemu-system-aarch64
```

The exact flag set is in [`scripts/build-qemu-wasm.sh`](../scripts/build-qemu-wasm.sh). Do not
underestimate the Emscripten host layer: glib, pixman, coroutines, `mmap`, signals and clocks all
need WASM-compatible shims.

## 5. Workstream B — browser display backend

QEMU's UI layer exposes `DisplayChangeListenerOps`. Implement a new backend, e.g.
`ui/wasm-display.c`, that:

1. Allocates a `SharedArrayBuffer` for the framebuffer plus a small control block
   (`width`, `height`, `stride`, `format`, `frame_id`, dirty rectangle).
2. Implements `dpy_gfx_update` / `dpy_gfx_update_dirty` to copy pixels into the buffer using
   `Atomics` or a double-buffer + sequence counter.
3. Signals the main thread (via `postMessage` or an `Atomics.waitAsync` watcher).
4. Lets the UI paint the buffer to a `<canvas>` with `putImageData` or a WebGL texture.

Design notes:

- iOS software rendering produces ARGB surfaces. Normalize to RGBA8888 in the backend.
- On t8030, backboardd can request compressed surfaces. Software rendering and linear surfaces
  must work with the t8030 chip ID.
- Do not copy the full 1170×2532 frame on every update. Track dirty rectangles.
- Keep the UI thread free: the QEMU worker writes, the canvas reads, no synchronous round trips.

Acceptance: a Linux guest with a framebuffer or a booting iOS shows pixels in the device shell.

## 6. Workstream C — firmware and disk image

A bootable image is produced by restoring an IPSW. eShard used a second "companion" QEMU for USB.
That process stays on a Linux host:

1. Obtain an IPSW you own (iOS 14.0, iPhone 11,1 / `iPhone12,1`, build `18A373` or `18A5351d`).
2. Extend the t8030 SRAM, run PongoOS/checkra1n KPF or the eShard-style declarative patches.
3. Restore with the companion QEMU over USB.
4. Apply kernel patches: signature checks, KASLR/dyld ASLR, PAC handling, data migration skip,
   SEP/keybag stubs, backlight/idle sleep, `CommCenter` disable.
5. Patch userspace in the dyld cache: QuartzCore software rendering, `backboardd` pixel format,
   SpringBoard SEP/biometric paths.
6. Shut down cleanly and capture the raw disk.

Browser side:

- Stream the image from the origin with HTTP range requests, or store it in OPFS after a one-time
  import. Do not load multiple gigabytes into a JS `ArrayBuffer`.
- QEMU's block layer needs a WASM-friendly async driver. A read-only raw image with an LRU block
  cache is the simplest path; writes can go to a small overlay.

Legal: iOS firmware is Apple proprietary. Do not commit or redistribute IPSWs, restored images,
dyld caches, or Apple binaries. Document that users must supply their own.

## 7. Workstream D — touch and keyboard

- The serial console already accepts keyboard input. For iOS, map the browser pointer to the
  emulated multitouch device.
- eShard's finding: `backboardd` rejects injected touch unless an `AppleMultitouchDevice` IO
  service exists. Implement the SPI multitouch stub (`HIDTransportDeviceSPI` →
  `AppleMultitouchDevice`) with enough firmware/command responses to enumerate, then inject
  digitizer events as that device ID.
- Alternative: add a `virtio-input` device and patch iOS to accept it. More invasive.
- Map hardware keys (power, volume) to the shell's side buttons later.

Acceptance: tap, drag and text entry work on the lock screen and in Settings.

## 8. Performance expectations

QEMU's WASM TCG translates hot guest basic blocks to WebAssembly modules at runtime; cold blocks
run in the TCI interpreter. The qemu-wasm project reports usable Linux boots, but iOS is much
heavier:

- Native t8030 boot on a fast x86 host: minutes.
- Browser boot: likely **10–40 minutes** on a desktop, longer on laptops.
- SpringBoard animations will not be smooth without a GPU path.
- Expect 4–8 GB of tab memory for the guest plus TCG cache. Mobile browsers will struggle.

Plan for a boot-progress UI, checkpointing (QEMU migration snapshots), and a "resume from
snapshot" path. Do not promise interactive performance before measuring.

Native and browser probes both identify the Apple ANS NVMe controller as the
current migration blocker. Upstream QEMU 11.1 serializes the controller and
its queues for a single namespace. The t8030 profile attaches seven, including
the Apple NVRAM namespace, and uses Apple-specific submission queue entries.
A native checkpoint therefore needs a multi-namespace ANS adaptation and a
device-state audit. Browser restore also needs the writable disk overlays to
match the saved guest state. [Upstream NVMe migration implementation](https://github.com/qemu/qemu/blob/v11.1.0/hw/nvme/ctrl.c#L9631)

## 9. Suggested milestones

| Milestone | Deliverable | Rough effort |
| --- | --- | --- |
| M1 | t8030 builds under Emscripten, serial output in browser | 2–4 weeks |
| M2 | Browser framebuffer backend + canvas | 1–2 weeks |
| M3 | Restored iOS image boots to kernel messages | 2–4 weeks |
| M4 | PreBoard / SpringBoard UI visible | 2–4 weeks |
| M5 | Touch input + setup assistant | 1–2 weeks |
| M6 | Networking, audio, snapshots | open-ended |

These assume an engineer already comfortable with QEMU internals and Emscripten. The estimates
are optimistic and exclude the firmware patching rabbit hole.

## 10. References

- eShard, *Emulating an iPhone in QEMU — Part I*:
  https://www.eshard.com/blog/emulating-ios-14-with-qemu
- eShard, *Part II*: https://eshard.com/blog/emulating-ios-14-with-qemu-part2
- qemu-t8030: https://github.com/TrungNguyen1909/qemu-t8030
- QEMUAppleSilicon: https://github.com/ChefKissInc/QEMUAppleSilicon
- qemu-wasm: https://github.com/ktock/qemu-wasm
- qemu-wasm demo: https://ktock.github.io/qemu-wasm-demo/
- QEMU display API: `ui/console.c`, `include/ui/console.h`, `DisplayChangeListenerOps`
- QEMU WASM upstream discussion: https://lists.gnu.org/archive/html/qemu-arm/2025-04/msg00153.html
