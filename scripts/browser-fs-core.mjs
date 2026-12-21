import fsp from 'node:fs/promises'
import path from 'node:path'

export function createRoots({ workRoot, runtimeRoot, metalRoot }) {
  const roots = {}
  if (workRoot) roots.work = path.resolve(workRoot)
  if (runtimeRoot) roots.runtime = path.resolve(runtimeRoot)
  if (metalRoot) roots.metal = path.resolve(metalRoot)
  return roots
}

const METAL_OVERRIDE = '/System/Library/Frameworks/Metal.framework/Metal'
const METAL_FRAMEWORK = '/System/Library/Frameworks/Metal.framework'

function safe(roots, rootName, p) {
  if (rootName === 'runtime' && roots.metal && p === METAL_OVERRIDE) return path.join(roots.metal, 'Metal')
  const base = roots[rootName]
  if (!base) return null
  const full = path.resolve(base, '.' + (p.startsWith('/') ? p : '/' + p))
  if (full !== base && !full.startsWith(base + path.sep)) return null
  return full
}

// The iOS RuntimeRoot never changes during a boot, and SpringBoard stats the
// same tens of thousands of paths over and over. Cache those answers; the
// writable workdir is intentionally not cached.
const runtimeStatCache = new Map()
const runtimeListCache = new Map()

export const fsStats = {
  stat: 0,
  list: 0,
  read: 0,
  readlink: 0,
  readBytes: 0,
  reads: new Map(),
}

function noteRead(rootName, p, bytes) {
  fsStats.read++
  fsStats.readBytes += bytes
  const k = `${rootName}:${p}`
  const e = fsStats.reads.get(k) || { count: 0, bytes: 0 }
  e.count++
  e.bytes += bytes
  fsStats.reads.set(k, e)
}

export function fsStatsSnapshot() {
  return {
    stat: fsStats.stat,
    list: fsStats.list,
    read: fsStats.read,
    readlink: fsStats.readlink,
    readBytes: fsStats.readBytes,
    top: [...fsStats.reads.entries()]
      .sort((a, b) => b[1].bytes - a[1].bytes)
      .slice(0, 25)
      .map(([path, v]) => ({ path, ...v })),
  }
}

async function stat(roots, rootName, p) {
  const full = safe(roots, rootName, p)
  if (!full) return { error: 'EACCES' }
  if (rootName === 'runtime') {
    const hit = runtimeStatCache.get(p)
    if (hit) return hit
  }
  try {
    const s = await fsp.lstat(full)
    const type = s.isDirectory() ? 'dir' : s.isSymbolicLink() ? 'symlink' : 'file'
    const out = {
      type,
      size: s.size,
      mode: s.mode & 0o7777,
      ino: s.ino,
      dev: s.dev,
      nlink: s.nlink,
      uid: s.uid,
      gid: s.gid,
      mtimeMs: s.mtimeMs,
      target: type === 'symlink' ? await fsp.readlink(full) : undefined,
    }
    if (rootName === 'runtime') runtimeStatCache.set(p, out)
    return out
  } catch (e) {
    return { error: e.code === 'ENOENT' ? 'ENOENT' : 'EIO' }
  }
}

async function list(roots, rootName, p) {
  const full = safe(roots, rootName, p)
  if (!full) return { error: 'EACCES' }
  if (rootName === 'runtime') {
    const hit = runtimeListCache.get(p)
    if (hit) return hit
  }
  try {
    const ents = await fsp.readdir(full, { withFileTypes: true })
    const entries = []
    for (let i = 0; i < ents.length; i += 64) {
      entries.push(...await Promise.all(ents.slice(i, i + 64).map(async (d) => {
        const child = path.join(full, d.name)
        let st = null
        try { st = await fsp.lstat(child) } catch {}
        const type = st ? (st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file') : (d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'file')
        const out = {
          name: d.name,
          type,
          ino: st?.ino ?? 0,
          dev: st?.dev,
          size: st ? st.size : 0,
          mode: st ? (st.mode & 0o7777) : (type === 'dir' ? 0o755 : 0o644),
          mtimeMs: st?.mtimeMs,
        }
        if (type === 'symlink') {
          try { out.target = await fsp.readlink(child) } catch {}
        }
        return out
      })))
    }
    if (rootName === 'runtime' && roots.metal && p === METAL_FRAMEWORK && !entries.some((e) => e.name === 'Metal')) {
      try {
        const a = await stat(roots, 'runtime', METAL_OVERRIDE)
        if (!a.error) entries.push({ name: 'Metal', type: 'file', ino: a.ino })
      } catch {}
    }
    const out = { entries }
    if (rootName === 'runtime') runtimeListCache.set(p, out)
    return out
  } catch (e) {
    return { error: e.code === 'ENOENT' ? 'ENOENT' : 'EIO' }
  }
}

function json(res, v, code = 200) {
  const b = Buffer.from(JSON.stringify(v))
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length, 'cache-control': 'no-store' })
  res.end(b)
}

// Handles /fs/stat, /fs/list, /fs/readlink and /fs/read. Returns true when handled.
export async function handleFsRequest(req, res, roots) {
  const u = new URL(req.url || '/', 'http://x')
  if (!u.pathname.startsWith('/fs/')) return false
  if (!roots.runtime) {
    json(res, { error: 'SIMUWEB_RUNTIME_ROOT is not set on the dev server' }, 503)
    return true
  }
  try {
    if (u.pathname === '/fs/stats') {
      const snap = fsStatsSnapshot()
      if (u.searchParams.get('reset')) {
        fsStats.stat = fsStats.list = fsStats.read = fsStats.readlink = fsStats.readBytes = 0
        fsStats.reads.clear()
      }
      return json(res, snap), true
    }
    if (u.pathname === '/fs/stat') {
      fsStats.stat++
      return json(res, await stat(roots, u.searchParams.get('root'), u.searchParams.get('path') || '/')), true
    }
    if (u.pathname === '/fs/list') {
      fsStats.list++
      return json(res, await list(roots, u.searchParams.get('root'), u.searchParams.get('path') || '/')), true
    }
    if (u.pathname === '/fs/readlink') {
      fsStats.readlink++
      const s = await stat(roots, u.searchParams.get('root'), u.searchParams.get('path') || '/')
      return json(res, s.error ? s : { target: s.target }), true
    }
    if (u.pathname === '/fs/read') {
      const full = safe(roots, u.searchParams.get('root'), u.searchParams.get('path') || '/')
      if (!full) { json(res, { error: 'EACCES' }, 403); return true }
      const off = Number(u.searchParams.get('offset') || 0)
      const len = Math.min(Number(u.searchParams.get('length') || 65536), 8 * 1024 * 1024)
      const fh = await fsp.open(full, 'r')
      try {
        const buf = Buffer.alloc(len)
        const { bytesRead } = await fh.read(buf, 0, len, off)
        noteRead(u.searchParams.get('root'), u.searchParams.get('path') || '/', bytesRead)
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytesRead, 'cache-control': 'no-store' })
        res.end(buf.subarray(0, bytesRead))
      } finally {
        await fh.close()
      }
      return true
    }
    json(res, { error: 'ENOENT' }, 404)
    return true
  } catch (e) {
    json(res, { error: 'EIO', detail: String(e) }, 500)
    return true
  }
}
