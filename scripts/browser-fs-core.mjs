import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

// Optional pinned inode/device table for the read-only runtime tree. The warm
// snapshot remembers 9p inode/device identity of files it touched (a lazy page
// fault after restore resolves by that identity); serving the same runtime from
// a copy with fresh inode numbers otherwise makes guest processes SIGBUS.
// Format: 'KWINO1\0\0' + u32 dev + u32 count + sorted (u32 ino, u16 len, path).
let runtimeInoMap
function getRuntimeInoMap() {
  if (runtimeInoMap !== undefined) return runtimeInoMap
  const file = process.env.SIMUWEB_RUNTIME_INO_MAP
  if (!file) return (runtimeInoMap = null)
  const buf = fs.readFileSync(file)
  if (buf.length < 16 || buf.toString('latin1', 0, 8) !== 'KWINO1\0\0') throw new Error(`bad runtime inode map: ${file}`)
  const dev = buf.readUInt32LE(8) >>> 0
  const count = buf.readUInt32LE(12)
  const offs = new Uint32Array(count + 1)
  let p = 16
  for (let i = 0; i < count; i++) {
    if (p + 6 > buf.length) throw new Error(`truncated runtime inode map: ${file}`)
    offs[i] = p
    p += 6 + buf.readUInt16LE(p + 4)
  }
  offs[count] = p
  if (p !== buf.length) throw new Error(`trailing bytes in runtime inode map: ${file}`)
  const lookup = (pathStr) => {
    const target = Buffer.from(pathStr, 'utf8')
    let lo = 0, hi = count - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const o = offs[mid]
      const len = buf.readUInt16LE(o + 4)
      const start = o + 6
      const c = Buffer.compare(buf.subarray(start, start + len), target)
      if (c === 0) return buf.readUInt32LE(o) >>> 0
      if (c < 0) lo = mid + 1
      else hi = mid - 1
    }
    return undefined
  }
  return (runtimeInoMap = { dev, count, lookup })
}

function runtimeIdentity(pathStr, hostIno, hostDev) {
  const map = getRuntimeInoMap()
  if (map) {
    const ino = map.lookup(pathStr)
    if (ino !== undefined) return { ino, dev: map.dev }
  }
  const dev = process.env.SIMUWEB_RUNTIME_DEV ? Number(process.env.SIMUWEB_RUNTIME_DEV) : hostDev
  return { ino: hostIno, dev }
}

export function createRoots({ workRoot, runtimeRoot, metalRoot, workspaceRoot, persistRoot }) {
  const roots = {}
  if (workRoot) roots.work = path.resolve(workRoot)
  if (runtimeRoot) roots.runtime = path.resolve(runtimeRoot)
  if (metalRoot) roots.metal = path.resolve(metalRoot)
  if (workspaceRoot) roots.workspace = path.resolve(workspaceRoot)
  if (persistRoot) roots.persist = path.resolve(persistRoot)
  return roots
}

const METAL_OVERRIDE = '/System/Library/Frameworks/Metal.framework/Metal'
const METAL_FRAMEWORK = '/System/Library/Frameworks/Metal.framework'

function normPath(p) {
  p = String(p || '/')
  if (!p.startsWith('/')) p = '/' + p
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p || '/'
}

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
    const ident = rootName === 'runtime' ? runtimeIdentity(normPath(p), s.ino, s.dev) : { ino: s.ino, dev: s.dev }
    const out = {
      type,
      size: s.size,
      mode: s.mode & 0o7777,
      ino: ident.ino,
      dev: ident.dev,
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
        const ident = rootName === 'runtime'
          ? runtimeIdentity((p === '/' ? '' : normPath(p)) + '/' + d.name, st?.ino ?? 0, st?.dev)
          : { ino: st?.ino ?? 0, dev: st?.dev }
        const out = {
          name: d.name,
          type,
          ino: ident.ino,
          dev: ident.dev,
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

async function readBody(req, limit = 64 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw Object.assign(new Error('request body too large'), { code: 'EFBIG' })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function handleWorkspaceWrite(req, res, roots, u) {
  // Writable host trees: /workspace (project workspace) and /persist
  // (persistent guest home/tools surviving tab reopen).
  const rootName = u.searchParams.get('root') || 'workspace'
  if (rootName !== 'workspace' && rootName !== 'persist') { json(res, { error: 'ENOSYS' }, 503); return }
  if (!roots[rootName]) { json(res, { error: 'ENOSYS' }, 503); return }
  const action = u.pathname.slice(4)
  const rel = u.searchParams.get('path') || '/'
  const full = safe(roots, rootName, rel)
  if (!full) { json(res, { error: 'EACCES' }); return }
  const target = (key) => safe(roots, rootName, u.searchParams.get(key) || '/')
  const reply = async (attrPath) => {
    if (!attrPath) { json(res, { ok: true }); return }
    const a = await stat(roots, rootName, attrPath)
    json(res, a)
  }
  try {
    switch (action) {
      case 'write': {
        const offset = Math.max(0, Number(u.searchParams.get('offset') || 0))
        const truncate = u.searchParams.get('truncate') === '1'
        const data = await readBody(req)
        const fh = await fsp.open(full, truncate ? 'w' : 'r+')
        try {
          if (truncate) await fh.truncate(0)
          if (data.length) await fh.write(data, 0, data.length, offset)
        } finally { await fh.close() }
        await reply(rel)
        return
      }
      case 'create': {
        const mode = Number(u.searchParams.get('mode') || 0o644) & 0o7777
        const fh = await fsp.open(full, 'wx', mode || 0o644)
        await fh.close()
        await reply(rel)
        return
      }
      case 'mkdir': {
        const mode = Number(u.searchParams.get('mode') || 0o755) & 0o7777
        await fsp.mkdir(full, { mode: mode || 0o755 })
        await reply(rel)
        return
      }
      case 'remove': {
        if (u.searchParams.get('dir') === '1') await fsp.rmdir(full)
        else await fsp.unlink(full)
        await reply(null)
        return
      }
      case 'rename': {
        const toFull = target('to')
        if (!toFull) { json(res, { error: 'EACCES' }); return }
        await fsp.rename(full, toFull)
        await reply(u.searchParams.get('to'))
        return
      }
      case 'symlink': {
        const linkTarget = u.searchParams.get('target') || ''
        await fsp.symlink(linkTarget, full)
        await reply(rel)
        return
      }
      case 'link': {
        const src = target('target')
        if (!src) { json(res, { error: 'EACCES' }); return }
        await fsp.link(src, full)
        await reply(rel)
        return
      }
      case 'setattr': {
        const raw = await readBody(req)
        const attr = raw.length ? JSON.parse(raw.toString('utf8')) : {}
        if (attr.mode !== undefined) await fsp.chmod(full, attr.mode & 0o7777)
        if (attr.size !== undefined) await fsp.truncate(full, attr.size)
        if (attr.atimeMs !== undefined || attr.mtimeMs !== undefined) {
          const st = await fsp.stat(full)
          const at = attr.atimeMs !== undefined ? new Date(attr.atimeMs) : st.atime
          const mt = attr.mtimeMs !== undefined ? new Date(attr.mtimeMs) : st.mtime
          await fsp.utimes(full, at, mt)
        }
        await reply(rel)
        return
      }
      default:
        json(res, { error: 'EOPNOTSUPP', detail: 'unknown workspace fs action' }, 404)
        return
    }
  } catch (e) {
    json(res, { error: e?.code || 'EIO', detail: String(e?.message || e) })
  }
}

// Handles /fs/stat, /fs/list, /fs/readlink and /fs/read, plus POST write
// operations for the writable workspace tree. Returns true when handled.
export async function handleFsRequest(req, res, roots) {
  const u = new URL(req.url || '/', 'http://x')
  if (!u.pathname.startsWith('/fs/')) return false
  const rootParam = u.searchParams.get('root') || 'runtime'
  if (rootParam === 'persist' && roots.persist) {
    // Allow resetting persistence by removing the directory while the server runs.
    try {
      if (typeof roots.persistEnsure === 'function') await roots.persistEnsure()
      else fs.mkdirSync(roots.persist, { recursive: true })
    } catch {}
  }
  if (req.method === 'POST' && (rootParam === 'workspace' || rootParam === 'persist')) {
    await handleWorkspaceWrite(req, res, roots, u)
    return true
  }
  if (rootParam === 'runtime' && !roots.runtime) {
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
