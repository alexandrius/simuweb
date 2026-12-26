# TinyARM migration attempt (branch `tinyarm-migration`)

This branch is an attempt to move SimuWeb off **unkernel/kwemu** toward
[TinyARM](https://github.com/xlab/tinyarm) (Apache-2.0), using the prebuilt
browser runtime and boot-pack format from
[Microterm](https://github.com/xlab/microterm) (Apache-2.0).

**Status:** browser-side TinyARM Linux guest is working (terminal, host
`/workspace` bridge, OPFS rootfs/data disk, live snapshots with warm resume).
The **iOS Simulator stack (`live.html`, Darling/x86Sim/SimuWebHost, `m2w`
WebGPU, `kwnet`, `SimFramebuffer`)** is still on unkernel; TinyARM is not a
drop-in replacement for that stack yet. The blockers are documented below.

## Try it

```sh
# 1. Download + expand the prebuilt Alpine ARM64 TinyARM pack (321 MiB raw;
#    stored in gitignored .simuweb-x86/tinyarm-packs/alpine-arm64/).
node scripts/fetch-tinyarm-pack.mjs alpine-arm64

# 2. Start the same local static/9p/Wisp server as the iOS runner.
node scripts/live-browser-server.mjs

# 3. Open the TinyARM guest page (Chrome/Edge with WebAssembly threads, JIT,
#    SharedArrayBuffer, OPFS; page must be cross-origin isolated).
open http://127.0.0.1:5192/tinyarm.html

# 4. Run the regression test (boot, PTY, /workspace writes/mv/rm, snapshot
#    save + reload resume).
node test/lean-tinyarm.mjs
```

Query parameters: `?smp=N` (default 2, max 8), `?jit=0`, `?workspace=0`,
`?snapshots=0`, `?pack=alpine-arm64-ios`, `?pack-base=https://...`.
Without a local mirror the page falls back to `https://cdn.microterm.dev/packs`.
The pack is not committed (it contains a Linux kernel/rootfs); see
`scripts/fetch-tinyarm-pack.mjs`.

## What works in this branch

- **TinyARM in a browser Worker** via `public/tinyarm/tinyarm.wasm` (3.0 MiB,
  sha256 `9428415164468c7cea6fef53fcb909ca5e0f10f22a1df77c7bf6739b988d0df9`),
  `tinyarm-jit.js`, `microterm-cpu-worker.js` (WASM SMP), Microterm's
  `microterm-worker.js` / `opfs-disk-worker.js` / WASI shim, and an Alpine
  Linux 3.25 ARM64 pack (Linux 7.4 kernel).
- **Real AArch64 Linux guest terminal** on a multiport virtio-console PTY
  channel (`/dev/hvc1` control + `/dev/vportXpN` shell), rendered with xterm.js
  in `public/tinyarm.html`.
- **Host `/workspace` bridge** (`public/tinyarm/workspace-http-worker.js`):
  Microterm's synchronous workspace RPC is backed by SimuWeb's local `/fs/*`
  HTTP workspace endpoints instead of OPFS. The shell starts in `/workspace`
  (a Microterm/SimuWeb bridge detail); guest shell edits, `mkdir`, `mv`,
  `rm`, permissions and symlinks affect `workspaces/ReactNativeDemo/`
  directly and round-trip immediately. Guest housekeeping dirs
  (`bin`, `.npm`, `.uv`, `.tinyarm-9p-meta`) are virtualized in memory so they
  do not pollute the host repository. TinyARM's workspace share is configured
  with `fs2: { security_model: "none", uid: 1000, gid: 1000 }` (patched into
  our copy of the worker) so host file permissions are used instead of an
  attach-model metadata db.
- **Persistent storage**: rootfs pack chunks stream into an OPFS rootfs cache;
  a lazy sparse ext4 data-disk overlay (`drive1`) holds `/home` and other
  writes, persisted across reloads in OPFS (1 GiB target in this prototype).
- **Live full-machine snapshots**: after boot/disk-quiet, Microterm's snapshot
  protocol (`\x1eMTMUX1|S|0|/snap/snapshot.bin`) saves CPU+devices+RAM to OPFS;
  reload restores `TASNAP02` and resumes the guest, then reopens a fresh shell
  channel and keeps `/workspace` working. Snapshot save/re-save after resume
  was verified.
- **SIMD/JIT + SMP**: 2 vCPU default, configurable; 1024 MiB guest RAM in the
  current desktop probe mode.

### Measured locally (headless Chrome, M1/macOS, local pack mirror, 2 vCPU)

- Cold boot to interactive `/workspace` shell: **~3.0–3.4 s** (first run
  streams the 321.8 MiB raw pack into OPFS; later runs restore rootfs from
  OPFS).
- Live snapshot: **~75 MiB**, saved ~0.7–1.5 s after requesting/quiet disk.
- Warm reload resume to shell: **~2.3–2.7 s** end-to-end (Microterm worker
  still fetches/compiles the WASM + config + opens OPFS handles; snapshot RAM
  restore itself is a fraction of that).

These are prototype numbers, not a general TinyARM vs unkernel benchmark.

## Microterm/TinyARM files vendored

`public/tinyarm/` contains unmodified upstream Apache-2.0 runtime pieces plus
small SimuWeb patches (all files retain upstream `LICENSE.*`):

- `tinyarm.wasm`, `tinyarm-jit.js` — downloaded from `microterm.dev/tinyarm/`.
- `browser_wasi_shim/index.js`, `browser_wasi_shim/wasi_defs.js` — Microterm's
  browser WASI shim. **Patch:** `path_rename` calls a Fd's real `path_rename`
  hook when present before falling back to its unlink+relink emulation; needed
  for host-backed workspace `mv`/rename across directories.
- `microterm-worker.js` — Microterm's TinyARM worker. **Patches:**
  1. `patchVmConfig` appends `fs2: { security_model: "none", ... }` when a
     workspace bridge is attached.
  2. `MicrotermRootPreopen.path_rename` routes `/workspace` renames to the
     workspace bridge (upstream fell through to an empty in-memory directory).
- `microterm-cpu-worker.js`, `opfs-disk-worker.js`,
  `microterm-ext4-template.mtsparse.gz` — Microterm upstream helpers.
- `workspace-http-worker.js` — original SimuWeb code (not upstream Microterm).

`public/tinyarm-runtime.mjs` is a compact JavaScript port of the subset of
Microterm's `VmRuntime` that SimuWeb needs (boot, MTMUX1 framing, pane
open/input/resize, workspace SAB bridge, OPFS data disk, snapshot watcher,
snapshot resume). `public/tinyarm.html` is the browser UI.

## Why the full iOS runner was not swapped to TinyARM

TinyARM is a complete AArch64 machine emulator (`machine: "aarch64"`) with
virtio consoles, block devices, net, RNG, 9p shares and a stock Linux kernel;
its `virt` machine has PL011/virtio-mmio and explicit `displays` descriptors.
It does **not** implement the custom devices/integration SimuWeb's unkernel
guest relies on:

| SimuWeb need | unkernel/kwemu today | TinyARM status |
|---|---|---|
| iOS guest rootfs | `public/unkernel/debian.erofs` (`KWDISTRO` + EROFS `kwroot`) + 5 GiB ext4 dyld-cache disk, booted by unkernel's built-in initramfs; `/work` and `/runtime` are HTTP-backed 9p mounts | Prebuilt packs use an ISO rootfs built by `layers-converter` (Docker) with TinyARM's `/sbin/init` + OCI rootfs; only `wasi0/wasi1/wasi2` 9p shares; no EROFS/custom initramfs path. Repacking the SimuWeb guest and mounting `/work` + `/runtime` would need a custom pack/init and likely custom worker preopens. |
| GPU (`m2w`) | guest `metalhostd` → `m2w_server` → **AF_VSOCK port 1019** → page-thread WebGPU executor; arena PFNs mapped through guest RAM SAB | No virtio-vsock / AF_VSOCK device and no virtio-gpu in TinyARM. Would require either adding vsock to TinyARM + rebuilding WASM (Zig 0.17.0, not installed here) or replacing `m2w_server`'s transport (e.g. shared memory/9p/network relay). The CPU `mtlvk` fallback could theoretically run, but much slower. |
| Guest network | unkernel `kwnet` device → browser Wisp WebSocket (`/live/wisp`) | stock virtio-net via WASI `socket=listenfd=4`; Microterm expects a layer-2 Ethernet-over-WebSocket `wsproxy` (gVisor netstack), not SimuWeb's Wisp TCP/UDP proxy. Needs either a wsproxy-compatible server or a TinyARM net backend matching Wisp. Not wired in this prototype (`enableNet: false`). |
| Display input/frame ring | page reads guest RAM `SharedArrayBuffer` directly; scans `SFBR` SimFramebuffer ring; sends touch via guest `simhid`/`simax` sockets | TinyARM worker keeps its WASM memory private in the Worker. The runtime would need a worker patch to share guest RAM (or read/relay frames from the worker); `displays` only describes framebuffers in RAM for hosts reading RAM directly. |
| Snapshot format | `KWSNAP1` unkernel snapshot (includes saved device state such as kwnet MAC, GPU sidecar `.m2wgpu`, 4 GiB RAM + disks) | TinyARM uses `TASNAP02` full-machine snapshots; incompatible with `KWSNAP1` and bound to TinyARM build/pack/SMP/RAM/data-disk generation; `virt` machine cannot snapshot. Existing SimuWeb warm snapshots cannot be reused; a new cold boot/snapshot build is required. |
| Guest kernel/tooling | custom unkernel Linux + x86Sim/Darling build; `port/` host shims, `mallocshim`, `darling-x86sim` tree in `.simuweb-x86/work/` | stock Linux 7.4 from pack (no unkernel patches/modules). Darling/x86Sim userland is aarch64 ELF Linux and *might* run on stock Linux, but that was not validated; the 27.3 runtime/large dyld cache and 9p layout assumptions are tightly coupled to the current guest. |
| Build environment | snapshots built locally from extracted iOS runtime; `port/` tooling local | No `zig` or `docker` on PATH in this environment; custom TinyARM devices/rootfs could not be compiled/baked here. Prototype uses prebuilt `tinyarm.wasm` + Microterm's prebuilt Alpine pack. |

### Practical next steps if continuing

1. **Keep the prototype parallel**: `public/tinyarm.html` gives a real
   browser-native TinyARM Linux guest + host workspace bridge without touching
   the working iOS runner (`live.html`, all existing tests still pass).
2. **To move the simulator itself**, the highest-value/riskiest items are:
   - Add `virtio-vsock` (or a replacement m2w transport) to TinyARM and rebuild
     `tinyarm.wasm` with Zig 0.17.0; wire `public/live-m2w.mjs` to it.
   - Patch the TinyARM worker to expose the shared WASM memory / ring reader or
     relay frames from a Worker; adapt `findSimfbRing` / touch bridge.
   - Repack the existing SimuWeb Linux guest rootfs + init for TinyARM (mount
     `/work`, `/runtime`, `/workspace`; carry x86sim/Darling and runtime files)
     and validate Darling + `SimuWebHost` on stock Linux 7.4.
   - Replace kwnet/Wisp with virtio-net + an Ethernet/Wisp bridge (or add a
     TinyARM net backend that speaks Wisp).
   - Build a new TinyARM snapshot cold-boot pipeline; `KWSNAP1` snapshots are
     not portable.
3. If the goal is only a faster **Linux guest terminal/workspace**, TinyARM is
   already a viable replacement for that isolated layer; the unkernel simulator
   could later talk to it via a shared host-workspace bridge or the iOS runner's
   guest terminal could be switched independently.

## Files changed

- `public/tinyarm.html` — TinyARM guest page (xterm terminal, status/log/controls).
- `public/tinyarm-runtime.mjs` — worker controller, MTMUX1 PTY framing,
  OPFS disk/snapshot watcher/resume, workspace SAB bridge.
- `public/tinyarm/*` — vendored TinyARM/Microterm runtime + original
  `workspace-http-worker.js`; licenses included.
- `scripts/fetch-tinyarm-pack.mjs` — fetch/verify/expand Microterm packs into
  gitignored `.simuweb-x86/tinyarm-packs/` (`npm run fetch:tinyarm`).
- `scripts/live-browser-server.mjs` — serves `/tinyarm-packs/*` from the local
  mini-mirror (same origin, COOP/COEP preserved).
- `scripts/browser-fs-core.mjs` — allow workspace/work `/fs/*` reads without an
  extracted iOS runtime root (TinyARM prototype does not need the iOS runtime).
- `test/lean-tinyarm.mjs` — boot/PTY/workspace/snapshot regression test.
- `docs/TINYARM_MIGRATION.md`, README notes.
