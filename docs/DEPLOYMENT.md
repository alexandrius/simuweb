# Deployment

## Requirements

1. **HTTPS or localhost.** Service workers and `SharedArrayBuffer` require a secure context.
2. **Cross-origin isolation.** Send both headers on the document (and ideally every response):

   ```
   Cross-Origin-Opener-Policy: same-origin
   Cross-Origin-Embedder-Policy: require-corp
   ```

3. **Correct MIME type** for the emulator binary: `application/wasm`.
4. **Enough bandwidth.** The first load fetches ~80 MB (55 MB WASM + 25 MB guest image).

## Build

```bash
npm ci
npm run build
# serve dist/
```

The build is fully static. `public/qemu/*` is copied verbatim; no server-side code is required.

## Header configuration

### Netlify

`public/_headers` is included in this repo and is copied to `dist/_headers`:

```
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin

/qemu/*.wasm
  Content-Type: application/wasm
  Cache-Control: public, max-age=31536000, immutable

/qemu/*
  Cache-Control: public, max-age=3600
```

### Vercel

`vercel.json` in the repo root configures the same headers for all routes.

### nginx

```nginx
server {
  listen 443 ssl;
  root /var/www/simuweb/dist;

  add_header Cross-Origin-Opener-Policy same-origin always;
  add_header Cross-Origin-Embedder-Policy require-corp always;
  add_header Cross-Origin-Resource-Policy same-origin always;

  types {
    application/wasm wasm;
  }

  location /qemu/ {
    add_header Cross-Origin-Opener-Policy same-origin always;
    add_header Cross-Origin-Embedder-Policy require-corp always;
    add_header Cache-Control "public, max-age=3600";
  }

  location / {
    try_files $uri $uri/ /index.html;
  }
}
```

### Caddy

```caddy
example.com {
  root * /srv/simuweb/dist
  header {
    Cross-Origin-Opener-Policy same-origin
    Cross-Origin-Embedder-Policy require-corp
    Cross-Origin-Resource-Policy same-origin
  }
  @wasm path /qemu/*.wasm
  header @wasm Content-Type application/wasm
  file_server
  try_files {path} /index.html
}
```

### GitHub Pages / static hosts without headers

GitHub Pages cannot set COOP/COEP. The app ships `coi-serviceworker.js`, which adds the headers
through a service worker:

- The first visit registers the worker and reloads once (sometimes twice while the worker takes
  control).
- Subsequent navigations are cross-origin isolated.
- The worker must be served from the site origin and the page must be HTTPS.
- If you deploy under `https://user.github.io/SimuWeb/`, set `base: '/SimuWeb/'` in
  `vite.config.ts` so asset URLs and the worker scope resolve correctly.

Test with:

```js
crossOriginIsolated // must be true
```

If it is `false`, the service worker did not take control. Hard-reload, check the Application →
Service Workers panel, and confirm the worker's scope covers `/`.

## Caching and releases

The files in `public/qemu/` keep fixed names (`out.js`, `qemu-system-aarch64.wasm`, …), so a
long `immutable` cache can serve stale emulator bits after an upgrade. Pick one:

- Add a content hash to the filenames and update `QEMU_DIR` / `load.js` accordingly.
- Or use `Cache-Control: no-cache` for `out.js`, `load.js` and the data file, and cache the WASM
  binary by ETag.
- Or version the directory (`/qemu/v2/…`) and update `src/lib/qemu.ts`.

## Large files

- 55 MB is under GitHub Pages' 100 MB per-file limit and well within Netlify/Vercel limits.
- Some CDNs compress `.wasm` with Brotli automatically; verify the `Content-Encoding` and that the
  server does not buffer the whole file before sending.
- HTTP range requests are not required for the current boot path, but they will be for a
  multi-gigabyte iOS disk image (see `docs/IOS_ROADMAP.md`).

## Security headers

Do not weaken COEP to `unsafe-none` to make third-party embeds work. Self-host the assets instead.
If you must embed cross-origin resources, use `Cross-Origin-Resource-Policy: cross-origin` on
those resources and `crossorigin` attributes on the tags.

## Local production check

```bash
npm run build
npm run preview
# open the printed URL; verify crossOriginIsolated === true
```
