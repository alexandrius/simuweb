# TinyARM / Microterm browser runtime (vendored)

These files power SimuWeb's TinyARM migration prototype (`/tinyarm.html`).
Upstream projects are Apache-2.0; see `LICENSE.tinyarm` and `LICENSE.microterm`.

Sources:
- TinyARM (`tinyarm.wasm`, `tinyarm-jit.js`): https://microterm.dev/tinyarm/
  (TinyARM commit `74dd28b`, WASM sha256
  `9428415164468c7cea6fef53fcb909ca5e0f10f22a1df77c7bf6739b988d0df9`)
- Microterm browser runtime (`microterm-worker.js`,
  `microterm-cpu-worker.js`, `opfs-disk-worker.js`,
  `microterm-ext4-template.mtsparse.gz`, `browser_wasi_shim/*`):
  https://github.com/xlab/microterm (commit `3b2f565`, runtime assets)
  with local SimuWeb patches noted in `docs/TINYARM_MIGRATION.md`.

`workspace-http-worker.js` is original SimuWeb code that bridges TinyARM's
workspace RPC to SimuWeb's local `/fs/*` host workspace endpoints.

Boot packs are NOT vendored here; fetch them into
`.simuweb-x86/tinyarm-packs/` with `node scripts/fetch-tinyarm-pack.mjs`.
