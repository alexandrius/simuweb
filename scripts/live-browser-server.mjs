#!/usr/bin/env node
// Static + ranged-file + 9p-over-HTTP server for the browser-native live
// simulator (public/live.html). Each tab restores the warm iOS snapshot in its
// own WorkerKernel and talks to this server only for:
//   - static assets under public/
//   - /fs/* 9p file operations on the work tree (writable), iOS runtime (ro),
//     and workspace tree (writable; mounted as /workspace in workspace mode)
//   - /live/terminal (classic host terminal) and /live/wisp (guest TCP/UDP)
// React Native bundling runs in the browser tab (Babel standalone + flow-parser);
// the server never spawns Metro/hermesc or watches files.
//   - /live/snapshot  ranged reads of the warm snapshot (streamed into guest RAM)
//   - /live/cache.img ranged reads of the snapshot's cache disk image
//
// The server runs no VM, no controller and no screenshot pipeline.
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { createRoots, handleFsRequest } from './browser-fs-core.mjs'
import { createHostBridge } from './live-host-bridge.mjs'
import { createWispBridge } from './live-wisp.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PUBLIC = path.join(ROOT, 'public')
const RUNTIME_REL = 'Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.3.simruntime/Contents/Resources/RuntimeRoot'
const RUNTIME_LOCAL = path.join(ROOT, '.simuweb-x86/iosruntime', RUNTIME_REL)
const RUNTIME_MOUNT = `/tmp/opencode/iosruntime/${RUNTIME_REL}`
// Prefer the extracted local runtime, then an installed CoreSimulator volume
// of the same iOS 27.3 build (24C64) the snapshot was built against, then the
// cryptex mount, then the legacy DMG mount at /tmp/opencode/iosruntime.
function findRuntimeRoot() {
  if (fs.existsSync(RUNTIME_LOCAL)) return RUNTIME_LOCAL
  try {
    const volumes = '/Library/Developer/CoreSimulator/Volumes'
    for (const d of fs.readdirSync(volumes).sort().reverse()) {
      const p = path.join(volumes, d, RUNTIME_REL)
      if (!fs.existsSync(p)) continue
      try {
        const out = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :ProductBuildVersion', path.join(p, 'System/Library/CoreServices/SystemVersion.plist')], { encoding: 'utf8' })
        if ((out.stdout || '').trim() === '24C64') return p
      } catch {}
    }
  } catch {}
  const base = '/private/var/run/com.apple.security.cryptexd/mnt'
  try {
    for (const d of fs.readdirSync(base).filter((n) => n.startsWith('com.apple.iPhoneOS.SimulatorRuntime-')).sort()) {
      const p = path.join(base, d, RUNTIME_REL)
      if (!fs.existsSync(p)) continue
      try {
        const out = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :ProductBuildVersion', path.join(p, 'System/Library/CoreServices/SystemVersion.plist')], { encoding: 'utf8' })
        if ((out.stdout || '').trim() === '24C64') return p
      } catch {}
    }
  } catch {}
  return RUNTIME_MOUNT
}
const SNAP_DIR = process.env.SIMUWEB_SNAPSHOT_DIR || path.join(ROOT, '.simuweb-x86/snapshots')
const WORK = process.env.LIVE_WORK || process.env.SIMUWEB_WORK_ROOT || path.join(ROOT, '.simuweb-x86/work')
const RUNTIME = process.env.SIMUWEB_RUNTIME_ROOT || findRuntimeRoot()
// Optional pinned inode/device map for snapshots built against a different
// runtime mount (see scripts/extract-ios-runtime.mjs). Only used when set.
const RUNTIME_INO_MAP = process.env.SIMUWEB_RUNTIME_INO_MAP || null
const hasSnapshotOverride = process.env.LIVE_SNAPSHOT || process.env.LIVE_CACHE_IMG
const versions = ['22', '21', '20']
const snapshotFor = (version) => `/tmp/opencode/warm-lean-snapshot-smp4v${version}.snap`
const cacheFor = (version) => `/tmp/opencode/cache-smp4v${version}.img`
const snapshot273m2w = path.join(SNAP_DIR, 'warm-lean-snapshot-27.3-m2w.snap')
const cache273m2w = path.join(SNAP_DIR, 'cache-27.3-m2w.img')
const useDefault273m2w = fs.existsSync(snapshot273m2w) && fs.existsSync(cache273m2w) && fs.existsSync(snapshot273m2w + '.m2wgpu')
const snapshot273 = path.join(SNAP_DIR, 'warm-lean-snapshot-27.3.snap')
const cache273 = path.join(SNAP_DIR, 'cache-27.3.img')
const useDefault273 = fs.existsSync(snapshot273) && fs.existsSync(cache273)
const version = hasSnapshotOverride ? '20' : useDefault273m2w || useDefault273 ? '27.3' : versions.find((v) => fs.existsSync(snapshotFor(v)) && fs.existsSync(cacheFor(v))) ?? '20'
const SNAPSHOT = process.env.LIVE_SNAPSHOT || (useDefault273m2w ? snapshot273m2w : useDefault273 ? snapshot273 : snapshotFor(version))
const CACHE = process.env.LIVE_CACHE_IMG || (useDefault273m2w ? cache273m2w : useDefault273 ? cache273 : cacheFor(version))
const M2W_STATE = process.env.LIVE_M2W_STATE || (SNAPSHOT + '.m2wgpu')
const cacheUrl = version === '20' || version === '27.3' ? '/live/cache.img' : `/live/cache.img?v=${version}`
const METAL = process.env.LIVE_METAL_HOST_DIR || path.join(ROOT, '.simuweb-x86/metal-host')
const DEPLOY_APPS_DIR = process.env.LIVE_DEPLOY_APPS_DIR || path.join(ROOT, 'artifacts/demo-apps')
const PREBUILT_APPS_DIR = process.env.SIMUWEB_PREBUILT_APPS_DIR || path.join(ROOT, 'artifacts/prebuilt')
const APP_DIRS = [DEPLOY_APPS_DIR, PREBUILT_APPS_DIR].filter((d, i, a) => a.indexOf(d) === i)
const RN_PROJECT = process.env.SIMUWEB_RN_PROJECT || path.join(ROOT, 'workspaces/ReactNativeDemo')
// Persistent guest home / installed CLI tools; mounted at /persist in the guest.
const PERSIST = process.env.SIMUWEB_PERSIST_ROOT || path.join(ROOT, '.simuweb-x86/persist')
const PERSIST_EXT4_TEMPLATE = path.join(ROOT, 'scripts/persist-ext4.img.gz')
const PERSIST_EXT4_SIZE = 2 * 1024 * 1024 * 1024
// 2 GiB sparse ext4 image for Codex's home: SQLite WAL needs native locks/mmap
// (which the 9p host-bridge FS cannot provide) and the background app-server
// daemon needs room for its release package/caches.
function isZeroBuffer(buf) {
  let i = 0
  for (; i + 4 <= buf.length; i += 4) if (buf.readUInt32LE(i) !== 0) return false
  for (; i < buf.length; i += 1) if (buf[i] !== 0) return false
  return true
}
async function ensurePersist() {
  fs.mkdirSync(path.join(PERSIST, '.state'), { recursive: true })
  const image = path.join(PERSIST, '.state/codex-home.img')
  if (fs.existsSync(image) || !fs.existsSync(PERSIST_EXT4_TEMPLATE)) return
  const gz = fs.readFileSync(PERSIST_EXT4_TEMPLATE)
  const tmp = `${image}.tmp-${process.pid}`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.ftruncateSync(fd, PERSIST_EXT4_SIZE)
    let offset = 0
    await new Promise((resolve, reject) => {
      const gunzip = zlib.createGunzip()
      gunzip.on('data', (buf) => {
        if (offset + buf.length > PERSIST_EXT4_SIZE) return reject(new Error('ext4 template larger than expected'))
        // Skip zero chunks so the host image stays sparse instead of allocating 2 GiB.
        if (!isZeroBuffer(buf)) fs.writeSync(fd, buf, 0, buf.length, offset)
        offset += buf.length
      })
      gunzip.on('error', reject)
      gunzip.on('end', () => {
        if (offset !== PERSIST_EXT4_SIZE) reject(new Error(`ext4 template is ${offset} bytes, expected ${PERSIST_EXT4_SIZE}`))
        else resolve()
      })
      gunzip.end(gz)
    })
  } catch (err) {
    try { fs.closeSync(fd) } catch {}
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw err
  }
  fs.closeSync(fd)
  fs.renameSync(tmp, image)
}
const PORT = Number(process.env.PORT || 5192)

// Seed the gitignored work tree with tracked guest helper files and the
// current mallocshim on a fresh checkout (mirrors run-live-node.mjs).
{
  fs.mkdirSync(WORK, { recursive: true })
  const guestSrc = path.join(ROOT, 'scripts/live-guest')
  for (const name of fs.readdirSync(guestSrc)) {
    const dst = path.join(WORK, name)
    if (!fs.existsSync(dst)) {
      fs.copyFileSync(path.join(guestSrc, name), dst)
      try { fs.chmodSync(dst, name === 'fixldapr2' || name === 'fixudot_once' ? 0o755 : 0o644) } catch {}
    }
  }
  const mallocDst = path.join(WORK, 'mallocshim.dylib')
  const mallocSrc = path.join(ROOT, 'port/mallocshim/mallocshim.dylib')
  if (!fs.existsSync(mallocDst) && fs.existsSync(mallocSrc)) {
    fs.copyFileSync(mallocSrc, mallocDst)
    try { fs.chmodSync(mallocDst, 0o755) } catch {}
  }
}

await ensurePersist()
const roots = createRoots({ workRoot: WORK, runtimeRoot: RUNTIME, metalRoot: METAL, workspaceRoot: RN_PROJECT, persistRoot: PERSIST })
roots.persistEnsure = ensurePersist

function listAppFiles(dir, rel = '') {
  let out = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.build' || ent.name === '.DS_Store' || ent.name === '__MACOSX') continue
    const abs = path.join(dir, ent.name)
    const r = rel ? rel + '/' + ent.name : ent.name
    if (ent.isDirectory()) out = out.concat(listAppFiles(abs, r))
    else if (ent.isFile()) out.push({ path: r, size: fs.statSync(abs).size })
  }
  return out
}
function findBuiltinAppDir(name) {
  if (!name || !name.endsWith('.app') || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return null
  for (const base of APP_DIRS) {
    const appDir = path.resolve(base, name)
    if (path.dirname(appDir) !== path.resolve(base)) continue
    if (fs.existsSync(path.join(appDir, 'Info.plist'))) return appDir
  }
  return null
}
function listBuiltinApps() {
  const byName = new Map()
  for (const base of APP_DIRS) {
    let names = []
    try { names = fs.readdirSync(base).filter((n) => n.endsWith('.app')).sort() } catch {}
    for (const name of names) {
      if (byName.has(name)) continue
      const dir = path.join(base, name)
      const files = listAppFiles(dir)
      if (files.some((f) => f.path === 'Info.plist')) byName.set(name, { name, files })
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}
function resolveBuiltinAppFile(name, rel) {
  const appDir = findBuiltinAppDir(name)
  if (!appDir) return null
  const file = path.resolve(appDir, rel || '')
  if (!file.startsWith(appDir + path.sep)) return null
  try { const st = fs.statSync(file); return st.isFile() ? file : null } catch { return null }
}
async function readRequestBody(req, limit = 4 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
function slotPlist(buffer, bundle, exec, name) {
  if (!bundle || !exec) throw new Error('bundle and exec are required')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'simuweb-plist-'))
  try {
    const inFile = path.join(tmp, 'Info.plist')
    fs.writeFileSync(inFile, buffer)
    const conv = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', inFile], { maxBuffer: 8 * 1024 * 1024 })
    if (conv.status !== 0) throw new Error('Info.plist is not a readable plist: ' + conv.stderr.toString().trim().slice(0, 200))
    const obj = JSON.parse(conv.stdout.toString('utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Info.plist root is not a dictionary')
    const origExec = typeof obj.CFBundleExecutable === 'string' ? obj.CFBundleExecutable : ''
    const origBundle = typeof obj.CFBundleIdentifier === 'string' ? obj.CFBundleIdentifier : ''
    const appName = name || obj.CFBundleDisplayName || obj.CFBundleName || 'App'
    obj.CFBundleIdentifier = bundle
    obj.CFBundleExecutable = exec
    obj.CFBundleDisplayName = appName
    obj.CFBundleName = appName
    obj.CFBundleSupportedPlatforms = ['iPhoneSimulator']
    obj.MinimumOSVersion = obj.MinimumOSVersion || '17.0'
    obj.UIDeviceFamily = [1]
    if (!obj.UIApplicationSceneManifest) obj.UIApplicationSceneManifest = { UIApplicationSupportsMultipleScenes: false }
    const jsonFile = path.join(tmp, 'Info.json')
    fs.writeFileSync(jsonFile, JSON.stringify(obj))
    const out = spawnSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', jsonFile], { maxBuffer: 8 * 1024 * 1024 })
    if (out.status !== 0) throw new Error('slot plist conversion failed: ' + out.stderr.toString().trim().slice(0, 200))
    return { executable: origExec, bundleId: origBundle, appName: String(appName), plist: out.stdout.toString('utf8') }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}
function typeOf(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
}

function parseRange(req, size) {
  const h = req.headers.range
  if (!h) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(h)
  if (!m) return { bad: true }
  let start, end
  if (m[1] === '' && m[2] !== '') {
    const suffix = Number(m[2])
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = m[1] ? Number(m[1]) : 0
    end = m[2] ? Number(m[2]) : size - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) return { bad: true }
  if (end >= size) end = size - 1
  return { start, end }
}

const liveStats = {
  cache: { requests: 0, bytes: 0 },
  snapshot: { requests: 0, bytes: 0 },
  startedAt: Date.now(),
}

async function serveFile(req, res, file, { noStore = false, stats } = {}) {
  const st = await fsp.stat(file)
  if (st.isDirectory()) { res.writeHead(404); res.end(); return }
  const headers = {
    'content-type': typeOf(file),
    'accept-ranges': 'bytes',
    'last-modified': st.mtime.toUTCString(),
    'cache-control': noStore ? 'no-store' : 'no-cache',
  }
  const r = parseRange(req, st.size)
  if (r?.bad) {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${st.size}` })
    res.end()
    return
  }
  if (r) {
    res.writeHead(206, { ...headers, 'content-length': r.end - r.start + 1, 'content-range': `bytes ${r.start}-${r.end}/${st.size}` })
    if (stats) { stats.requests++; stats.bytes += r.end - r.start + 1 }
    if (req.method === 'HEAD') return res.end()
    fs.createReadStream(file, { start: r.start, end: r.end }).pipe(res)
    return
  }
  res.writeHead(200, { ...headers, 'content-length': st.size })
  if (stats) { stats.requests++; stats.bytes += st.size }
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(file).pipe(res)
}

async function readSnapshotHeader(file) {
  const fh = await fsp.open(file, 'r')
  try {
    const head = Buffer.alloc(1024 * 1024)
    const { bytesRead } = await fh.read(head, 0, head.length, 0)
    const buf = head.subarray(0, bytesRead)
    if (buf.subarray(0, 8).toString() !== 'KWSNAP1\n') throw new Error('not a KWSNAP1 snapshot')
    const hlen = buf.readUInt32LE(8)
    if (12 + hlen > buf.length) throw new Error('snapshot header larger than 1 MiB')
    const header = JSON.parse(buf.subarray(12, 12 + hlen).toString('utf8'))
    const st = await fh.stat()
    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      offset: 12 + hlen + (header.inputBytes || 0),
      header,
    }
  } finally {
    await fh.close()
  }
}

const bridge = createHostBridge({
  root: ROOT,
  port: PORT,
  listAppFiles,
  serveFile,
  log: (line) => console.log(line),
  workspaceDir: RN_PROJECT,
})
const wisp = createWispBridge({ log: (line) => console.log(line) })
const XTERM_VENDOR = {
  '/live/vendor/xterm.js': path.join(ROOT, 'node_modules/@xterm/xterm/lib/xterm.js'),
  '/live/vendor/xterm.css': path.join(ROOT, 'node_modules/@xterm/xterm/css/xterm.css'),
  '/live/vendor/addon-fit.js': path.join(ROOT, 'node_modules/@xterm/addon-fit/lib/addon-fit.js'),
  '/live/vendor/babel.min.js': path.join(ROOT, 'node_modules/@babel/standalone/babel.min.js'),
}

// Source files for the browser-native RN packager. @babel/standalone is loaded
// as a classic script (above); flow-parser is a small CommonJS tree whose
// embedded Hermes parser WASM is loaded synchronously in the page.
let flowParserFilesBody = null
function flowParserFiles() {
  if (flowParserFilesBody) return flowParserFilesBody
  const files = {}
  for (const [pkg, sub] of [['flow-parser', 'dist'], ['flow-estree', 'dist']]) {
    const base = path.join(ROOT, 'node_modules', pkg, sub)
    if (!fs.existsSync(base)) throw new Error(`run npm install to provide ${pkg}`)
    const stack = ['']
    while (stack.length) {
      const rel = stack.pop()
      const dir = path.join(base, rel)
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${ent.name}` : ent.name
        if (ent.isDirectory()) stack.push(r)
        else if (ent.isFile() && ent.name.endsWith('.js')) {
          files[`/${pkg}/${sub}/${r}`] = fs.readFileSync(path.join(dir, ent.name), 'utf8')
        }
      }
    }
  }
  flowParserFilesBody = Buffer.from(JSON.stringify(files))
  return flowParserFilesBody
}

const server = http.createServer(async (req, res) => {
  try {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    if (await handleFsRequest(req, res, roots)) return

    const u = new URL(req.url || '/', 'http://x')
    if (bridge.handleHttp(req, res, u)) return
    if (u.pathname === '/') {
      res.writeHead(302, { location: '/live.html' })
      res.end()
      return
    }
    if (u.pathname === '/live/builtin-apps') {
      const body = Buffer.from(JSON.stringify({ apps: listBuiltinApps() }))
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    if (XTERM_VENDOR[u.pathname]) {
      if (!fs.existsSync(XTERM_VENDOR[u.pathname])) { res.writeHead(404); res.end('run npm install to provide vendor assets'); return }
      return await serveFile(req, res, XTERM_VENDOR[u.pathname], { noStore: true })
    }
    if (u.pathname === '/live/vendor/flow-parser-files') {
      const body = flowParserFiles()
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    if (u.pathname === '/live/builtin-app-file') {
      const file = resolveBuiltinAppFile(u.searchParams.get('name') || '', u.searchParams.get('path') || '')
      if (!file) { res.writeHead(404); res.end('no such built-in app file'); return }
      return await serveFile(req, res, file, { noStore: true })
    }
    if (u.pathname === '/live/slot-plist' && req.method === 'POST') {
      try {
        const body = await readRequestBody(req)
        const result = slotPlist(body, u.searchParams.get('bundle') || '', u.searchParams.get('exec') || '', u.searchParams.get('name') || '')
        const out = Buffer.from(JSON.stringify(result))
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': out.length, 'cache-control': 'no-store' })
        res.end(out)
      } catch (e) {
        const out = Buffer.from(JSON.stringify({ error: String(e?.message || e) }))
        res.writeHead(400, { 'content-type': 'application/json', 'content-length': out.length, 'cache-control': 'no-store' })
        res.end(out)
      }
      return
    }
    if (u.pathname === '/live/snapshot') {
      res.setHeader('X-SimuWeb-Cache-URL', cacheUrl)
      return await serveFile(req, res, SNAPSHOT, { noStore: true, stats: liveStats.snapshot })
    }
    if (u.pathname === '/live/m2wgpu') {
      if (!fs.existsSync(M2W_STATE)) { res.writeHead(404); res.end('no m2w GPU state'); return }
      return await serveFile(req, res, M2W_STATE, { noStore: true })
    }
    if (u.pathname === '/live/cache.img') {
      // A tab already running an older snapshot can still read its original disk after the upgrade.
      const requestedVersion = u.searchParams.get('v') ?? '20'
      if (!hasSnapshotOverride && version !== '27.3' && !versions.includes(requestedVersion)) {
        res.writeHead(404)
        return res.end('Unknown snapshot version')
      }
      return await serveFile(req, res, hasSnapshotOverride || version === '27.3' ? CACHE : cacheFor(requestedVersion), { noStore: true, stats: liveStats.cache })
    }
    if (u.pathname === '/live/stats') {
      const body = Buffer.from(JSON.stringify({ snapshotDisk: liveStats.snapshot, cacheDisk: liveStats.cache, snapshotPath: SNAPSHOT, cachePath: CACHE, now: Date.now() }))
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    if (u.pathname === '/live/manifest') {
      const snap = await readSnapshotHeader(SNAPSHOT)
      const body = Buffer.from(JSON.stringify({
        work: WORK,
        runtime: RUNTIME,
        runtimeInoMap: RUNTIME_INO_MAP,
        metal: METAL,
        snapshot: {
          url: '/live/snapshot',
          size: snap.size,
          offset: snap.offset,
          chunks: snap.header.chunks,
          memoryBytes: snap.header.memoryBytes,
          cpus: snap.header.cpus,
          disks: snap.header.disks,
        },
        cache: { url: cacheUrl, size: (await fsp.stat(CACHE)).size },
        m2w: { state: '/live/m2wgpu', present: fs.existsSync(M2W_STATE), size: fs.existsSync(M2W_STATE) ? fs.statSync(M2W_STATE).size : 0 },
        distro: { url: '/unkernel/debian.erofs', size: (await fsp.stat(path.join(PUBLIC, 'unkernel/debian.erofs'))).size },
      }))
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' })
      res.end(body)
      return
    }

    let p = decodeURIComponent(u.pathname)
    let file = path.join(PUBLIC, p)
    if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); res.end(); return }
    try {
      if ((await fsp.stat(file)).isDirectory()) file = path.join(file, 'index.html')
    } catch {
      res.writeHead(404); res.end('not found'); return
    }
    return await serveFile(req, res, file, { noStore: p.startsWith('/live') })
  } catch (e) {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
    res.end(String(e?.stack || e))
  }
})

bridge.attachUpgrade(server, (req, socket, head) => { if (!wisp.handleUpgrade(req, socket, head)) socket.destroy() })
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => { bridge.shutdown(); wisp.close(); process.exit(0) })
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`live-browser-server http://127.0.0.1:${PORT}/live.html`)
  console.log(`  work=${WORK}`)
  console.log(`  runtime=${RUNTIME}`)
  console.log(`  inoMap=${RUNTIME_INO_MAP || '(none)'}`)
  console.log(`  snapshot=${SNAPSHOT}`)
  console.log(`  cache=${CACHE}`)
  console.log(`  m2wState=${fs.existsSync(M2W_STATE) ? M2W_STATE : '(none)'}`)
  console.log(`  classic terminal=ws://127.0.0.1:${PORT}/live/terminal (host shell + simuweb helper; ?setup=0)`)
  console.log(`  guest network=ws://127.0.0.1:${PORT}/live/wisp (Wisp TCP/UDP proxy)`)
  console.log(`  rnProject=${RN_PROJECT}${fs.existsSync(RN_PROJECT) ? '' : ' (missing)'} (bundler runs in the browser tab; no host Metro process)`)
  console.log(`  persist=${PERSIST} (guest /persist: persistent home/tools)`)
})
