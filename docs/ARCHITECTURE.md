# Architecture

## 1. Goal and scope

SimuWeb is a browser host for QEMU system emulation compiled to WebAssembly. The long-term goal
is an iOS 14 guest in an iPhone-style shell; the current build is **Stage 1**: a real QEMU/WASM
runtime booting an AArch64 Linux guest, with the UI plumbing needed for a device display and
input later.

Non-goals for Stage 1:

- Booting iOS (see [IOS_ROADMAP.md](./IOS_ROADMAP.md)).
- Emulating Apple's GPU or Metal.
- Shipping Apple firmware or restored IPSWs.
- Passing app-store / production security review.

## 2. Stack

| Layer | Choice | Why |
| --- | --- | --- |
| Emulator | qemu-wasm (`qemu-system-aarch64`) | Threaded TCG, runs in a worker, proven Emscripten port |
| Guest | Buildroot/BusyBox aarch64 on `raspi3ap` | Small, boots quickly, exercises MMU/SMP/block/console |
| Terminal | xterm.js + xterm-pty + `@xterm/addon-fit` | Bridges QEMU's TTY to a browser terminal with reasonable line discipline; the fit addon sizes the grid to the phone screen and SIGWINCHes the guest |
| UI | React 18 + TypeScript + Vite | Small surface, fast dev loop |
| Isolation | COOP/COEP headers + `coi-serviceworker.js` | Required for `SharedArrayBuffer` and WASM threads |

The QEMU binary and guest image are **prebuilt artifacts**, not compiled by the web app. Their
provenance and checksums are in `scripts/fetch-qemu-assets.sh`.

## 3. Boot flow

```
index.html
  └─ coi-serviceworker.js         ensures cross-origin isolation on static hosts
  └─ main.tsx
       └─ App
            └─ useQemuSession
                 ├─ new Terminal() + xterm-pty master + fit addon
                 ├─ inject /qemu/load.js        (classic script, data package)
                 ├─ import /qemu/out.js         (ES module, Emscripten runtime)
                 ├─ default export (Module)     (starts QEMU in its worker)
                 └─ patch Module.TTY.poll
```

### Why two script formats?

Emscripten emits two pieces:

- `load.js` is a **classic** data-file loader. It reads the global `Module`, adds a run dependency,
  downloads `qemu-system-aarch64.data`, and unpacks `/pack/*` into the Emscripten filesystem.
- `out.js` is an **ES module** with a default export (the runtime initializer) and uses
  `import.meta.url` to locate the worker and WASM binary.

The app sets `window.Module` with the QEMU command line and `locateFile`, injects `load.js` with a
`<script>` tag, then imports `out.js` dynamically. Vite must not transform either file, which is
why they live in `public/qemu/` and are imported through a runtime URL with `@vite-ignore`.

### Threading model

The WASM build uses `-sPROXY_TO_PTHREAD=1` and MTTCG:

- QEMU's `main()` and vCPU threads run in a **Web Worker**.
- The UI thread owns the DOM, xterm, and the `pty` object.
- xterm-pty's `emscripten-pty.js` (compiled into the WASM glue) proxies TTY syscalls between the
  worker and the UI thread.
- `Module.pty` must be set **before** `initEmscriptenModule` runs, or QEMU has no stdio.

The UI patches `Module.TTY.stream_ops.poll` after initialization to avoid a busy-wait in the
interactive path. This mirrors the upstream qemu-wasm demo.

## 4. Source map

```
src/
  App.tsx                   layout, isolation gate, top bar
  components/
    DeviceShell.tsx         phone frame, status bar, scaling, boot overlay
    SessionPanel.tsx        status, specs, quick commands, log export
    RuntimePanel.tsx        capability checks (SAB, threads, isolation)
    IosPanel.tsx            image slot + iOS milestone list
    EventLog.tsx            boot timeline
    DocsModal.tsx           port plan + external references
    Icons.tsx               inline SVG icons
  lib/
    qemu.ts                 QEMU arguments, module loading, PTY bridge, scan
    useQemuSession.ts       React lifecycle, terminal instance, session state
  styles.css                design system and layout
public/qemu/
  out.js                    Emscripten ES module runtime
  qemu-system-aarch64.wasm  QEMU binary (55 MB)
  qemu-system-aarch64.worker.js
  qemu-system-aarch64.data  packed dtb + kernel + rootfs (25 MB)
  load.js                   data package loader
public/coi-serviceworker.js isolation fallback for static hosting
docs/                       this file, roadmap, deployment
scripts/                    asset fetcher, upstream build script
test/                       Playwright smoke test and screenshots
```

## 5. Cross-origin isolation

`SharedArrayBuffer` is unavailable unless the document is cross-origin isolated. In development
and preview, Vite sets:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: same-origin
```

On a static host that cannot set headers, `coi-serviceworker.js` intercepts fetches and adds the
headers. It reloads the page once after registration. The app checks `crossOriginIsolated` and
`WebAssembly.Memory({ shared: true })` before booting and renders a setup screen if either fails.

See [DEPLOYMENT.md](./DEPLOYMENT.md) for host-specific configuration.

## 6. Session lifecycle

- A session is claimed once per page load. There is no clean way to restart the Emscripten
  runtime in place (workers, shared memory, FS), so "Reboot" reloads the page.
- The boot overlay hides on the first serial byte, not when the shell is ready. This exposes the
  kernel log early and makes the wait legible.
- The app detects `Please press Enter to activate this console` and sends Enter automatically.
  It also detects `login:` and sends `root`.
- Shell readiness is detected from a prompt ending in `#` or `$`. Quick-command chips are
  disabled until then.
- The terminal is fitted to the device screen with `@xterm/addon-fit` (54 × 51 cells on a
  393 × 852 screen at the default font). Resizing the window does not resize the phone, so the
  guest grid stays stable; the initial fit is reported to the guest through `TIOCGWINSZ`.
- Boot time is measured from `bootQemu()` to the first output; the final value is overwritten when
  the shell prompt appears.

## 7. Changing the guest

The QEMU command line lives in `src/lib/qemu.ts` (`QEMU_ARGS`). To boot a different AArch64
kernel/rootfs:

1. Replace the files in `qemu-system-aarch64.data` (or repack with Emscripten's
   `file_packager.py`).
2. Update `QEMU_ARGS` (`-M`, `-dtb`, `-kernel`, `-drive`, `-append`).
3. Update the session spec labels in `SessionPanel.tsx` and the image card in `IosPanel.tsx`.

For iOS, the machine is `t8030`, the disk is a restored raw image, and the kernel/dtb come from
the image — not from `/pack`. Do not fake this by pointing `raspi3ap` at an IPSW; it will not
boot.

## 8. Security and trust

- QEMU/WASM runs inside the browser sandbox, but a guest can still consume CPU and memory. Treat
  guest images as untrusted input.
- The current build has no network device (`-nic none`) and no host filesystem sharing. Keep it
  that way until a threat model exists.
- Do not add a QEMU monitor or GDB stub to the public UI without authentication.
- The app serves large binary assets; ensure your host does not allow arbitrary uploads into
  `public/qemu/`.

## 9. Testing

- `npm run build` type-checks (`tsc -b`) and bundles the production app.
- `npm run test:smoke` boots `dist/` in headless Chromium, waits for the guest shell, types
  `uname -a` into the device, clicks a quick command, downloads the serial log and asserts on the
  transcript. It also fails on uncaught page errors or console errors. Requires
  `npx playwright install chromium` once.
- Manual: confirm `crossOriginIsolated === true` in DevTools; watch the Network panel for the
  55 MB WASM and 25 MB data package; check that the guest answers on the serial console.
