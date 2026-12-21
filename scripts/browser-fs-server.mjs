import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRoots, handleFsRequest } from './browser-fs-core.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const roots = createRoots({
  workRoot: process.env.SIMUWEB_WORK_ROOT || path.join(root, '.simuweb-x86/unkernel'),
  runtimeRoot: process.env.SIMUWEB_RUNTIME_ROOT,
})
if (!roots.runtime) {
  console.error('SIMUWEB_RUNTIME_ROOT is required')
  process.exit(1)
}

const dist = path.join(root, 'dist')
const publicDir = path.join(root, 'public')
let staticRoot = publicDir
try {
  if (process.env.STATIC_ROOT !== 'public' && (await fsp.stat(path.join(dist, 'index.html'))).isFile()) staticRoot = dist
} catch {}

const server = http.createServer(async (req, res) => {
  try {
    // SharedArrayBuffer (SMP CPUs and the worker's shared vsock transport)
    // needs a cross-origin isolated page. Vite sets these in dev; the
    // standalone server must set them too or every 9p round trip costs a
    // 20 ms message instead of the shared ring.
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    if (await handleFsRequest(req, res, roots)) return

    const u = new URL(req.url, 'http://x')
    let p = decodeURIComponent(u.pathname)
    if (p === '/') p = '/index.html'
    let file = path.join(staticRoot, p)
    if (staticRoot === dist) {
      try {
        const s = await fsp.stat(file)
        if (s.isDirectory()) file = path.join(file, 'index.html')
      } catch {
        file = path.join(dist, 'index.html')
      }
    }
    if (!file.startsWith(staticRoot + path.sep) && file !== staticRoot) {
      res.writeHead(403); return res.end()
    }
    const s = await fsp.stat(file)
    if (s.isDirectory()) { res.writeHead(404); return res.end() }
    const range = req.headers.range
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (m) {
        let start = m[1] ? Number(m[1]) : 0
        let end = m[2] ? Number(m[2]) : s.size - 1
        if (end >= s.size) end = s.size - 1
        if (start > end) { res.writeHead(416, { 'content-range': `bytes */${s.size}` }); return res.end() }
        res.writeHead(206, {
          'content-type': typeOf(file),
          'content-length': end - start + 1,
          'content-range': `bytes ${start}-${end}/${s.size}`,
          'accept-ranges': 'bytes',
        })
        return fs.createReadStream(file, { start, end }).pipe(res)
      }
    }
    res.writeHead(200, { 'content-type': typeOf(file), 'content-length': s.size, 'accept-ranges': 'bytes' })
    fs.createReadStream(file).pipe(res)
  } catch (e) {
    res.writeHead(500); res.end(String(e && e.stack || e))
  }
})

function typeOf(f) {
  if (f.endsWith('.mjs') || f.endsWith('.js')) return 'text/javascript'
  if (f.endsWith('.html')) return 'text/html'
  if (f.endsWith('.css')) return 'text/css'
  if (f.endsWith('.wasm')) return 'application/wasm'
  if (f.endsWith('.json')) return 'application/json'
  if (f.endsWith('.svg')) return 'image/svg+xml'
  if (f.endsWith('.png')) return 'image/png'
  return 'application/octet-stream'
}

const port = Number(process.env.PORT || 5180)
server.listen(port, '127.0.0.1', () => console.log(`browser-fs-server on ${port}`))
