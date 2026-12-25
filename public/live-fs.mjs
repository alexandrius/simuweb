// Browser-side Fs for the unkernel 9p server: a read-through HTTP base with an
// in-memory copy-on-write overlay for writable trees. Directory listings carry
// full attributes, so stat/readdir/readlink are answered from page memory; only
// file data reads hit the server (whole files <= 8 MiB or 1 MiB blocks with
// 8 MiB ranged runs and an LRU cache).

const enc = encodeURIComponent
const err = (code, msg) => Object.assign(new Error(msg || code), { code })
const BLOCK = 1024 * 1024
const WHOLE_MAX = 8 * 1024 * 1024
const MAX_RUN = 8 * 1024 * 1024
const CACHE_MAX = 384 * 1024 * 1024
const BLOCK_MAX = 384 * 1024 * 1024

function toAttr(a) {
  const dir = a.type === 'dir'
  const t = a.mtimeMs ?? Date.now()
  return {
    type: a.type,
    size: dir ? 4096 : (a.type === 'symlink' && a.target !== undefined ? a.target.length : (a.size ?? 0)),
    mode: a.mode ?? (dir ? 0o755 : a.type === 'symlink' ? 0o777 : 0o644),
    uid: a.uid ?? 0,
    gid: a.gid ?? 0,
    nlink: a.nlink ?? 1,
    ino: a.ino ?? 0,
    ...(a.dev !== undefined ? { dev: a.dev } : {}),
    atimeMs: t,
    mtimeMs: t,
    ctimeMs: t,
    version: a.version ?? t,
    ...(a.target !== undefined ? { target: a.target } : {}),
  }
}

export function makeHttpFs({ root, writable = false, cacheStats }) {
  const j = async (u) => {
    const r = await fetch(u, { cache: 'no-store' })
    if (!r.ok) throw err('EIO', `HTTP ${r.status}`)
    return r.json()
  }
  const fetchRange = async (p, offset, length) => {
    const r = await fetch(`/fs/read?root=${root}&path=${enc(p)}&offset=${offset}&length=${length}`, { cache: 'no-store' })
    if (!r.ok) throw err('EIO', `read ${p}: HTTP ${r.status}`)
    return new Uint8Array(await r.arrayBuffer())
  }

  // ---- base tree caches (the HTTP base is immutable for the page's life) ----
  const statCache = new Map()
  const listCache = new Map()
  const wholeCache = new Map()
  const blockCache = new Map()
  const inflight = new Map()
  let cacheBytes = 0
  let blockBytes = 0
  const note = (kind, bytes) => { if (cacheStats) cacheStats[kind] = (cacheStats[kind] || 0) + bytes }

  const cacheWhole = (p, data) => {
    if (data.length > WHOLE_MAX) return
    const prev = wholeCache.get(p)
    if (prev) { cacheBytes -= prev.length; wholeCache.delete(p) }
    wholeCache.set(p, data)
    cacheBytes += data.length
    while (cacheBytes > CACHE_MAX && wholeCache.size) {
      const [k, v] = wholeCache.entries().next().value
      wholeCache.delete(k)
      cacheBytes -= v.length
    }
  }
  const cacheBlock = (key, data) => {
    const prev = blockCache.get(key)
    if (prev) { blockBytes -= prev.length; blockCache.delete(key) }
    blockCache.set(key, data)
    blockBytes += data.length
    while (blockBytes > BLOCK_MAX && blockCache.size) {
      const [k, v] = blockCache.entries().next().value
      blockCache.delete(k)
      blockBytes -= v.length
    }
  }

  async function serverStat(p) {
    const hit = statCache.get(p)
    if (hit) return hit
    const a = await j(`/fs/stat?root=${root}&path=${enc(p)}`)
    if (a.error) throw err(a.error, `${p}: ${a.error}`)
    const attr = toAttr(a)
    statCache.set(p, attr)
    return attr
  }
  async function serverList(p) {
    const hit = listCache.get(p)
    if (hit) return hit
    const a = await j(`/fs/list?root=${root}&path=${enc(p)}`)
    if (a.error) throw err(a.error, `${p}: ${a.error}`)
    const base = p === '/' ? '' : p
    const entries = a.entries.map((e) => {
      const cp = base + '/' + e.name
      statCache.set(cp, toAttr(e))
      return { name: e.name, type: e.type, ino: e.ino, ...(e.dev !== undefined ? { dev: e.dev } : {}) }
    })
    listCache.set(p, entries)
    return entries
  }

  async function readBase(p, size, offset, length) {
    if (offset < 0) offset = 0
    const end = Math.min(size, offset + length)
    if (end <= offset) return new Uint8Array(0)
    const want = end - offset
    if (size <= WHOLE_MAX) {
      let whole = wholeCache.get(p)
      if (!whole) {
        let pr = inflight.get(p)
        if (!pr) {
          pr = fetchRange(p, 0, size).then((d) => { cacheWhole(p, d); return d }).finally(() => inflight.delete(p))
          inflight.set(p, pr)
        }
        whole = await pr
      }
      note('whole', want)
      return whole.subarray(offset, end)
    }
    const b0 = Math.floor(offset / BLOCK)
    const b1 = Math.floor((end - 1) / BLOCK)
    const runs = []
    let runStart = -1, runCount = 0
    const closeRun = () => {
      if (runStart >= 0) runs.push([runStart, runCount])
      runStart = -1; runCount = 0
    }
    for (let b = b0; b <= b1; b++) {
      if (blockCache.has(`${p}@${b}`)) { closeRun(); continue }
      if (runStart < 0) runStart = b
      runCount++
      if (runCount * BLOCK >= MAX_RUN) closeRun()
    }
    closeRun()
    if (runs.length) {
      const totalBlocks = Math.ceil(size / BLOCK)
      const last = runs[runs.length - 1]
      let endBlock = last[0] + last[1]
      let extra = 0
      while (endBlock < totalBlocks && extra < 4 && !blockCache.has(`${p}@${endBlock}`)) { extra++; endBlock++ }
      last[1] += extra
    }
    if (runs.length) {
      await Promise.all(runs.map(async ([start, count]) => {
        const lo = start * BLOCK
        const hi = Math.min(size, (start + count) * BLOCK)
        const key = `${p}@${lo}-${hi}`
        let pr = inflight.get(key)
        if (!pr) {
          pr = fetchRange(p, lo, hi - lo).then((d) => {
            for (let i = 0; i < count; i++) {
              const s = i * BLOCK
              if (s >= d.length) break
              const slice = d.subarray(s, Math.min(d.length, s + BLOCK))
              cacheBlock(`${p}@${start + i}`, slice.length === BLOCK ? slice : slice.slice())
            }
            return d
          }).finally(() => inflight.delete(key))
          inflight.set(key, pr)
        }
        await pr
      }))
    }
    const out = new Uint8Array(want)
    for (let b = b0; b <= b1; b++) {
      const key = `${p}@${b}`
      let blk = blockCache.get(key)
      if (!blk) throw err('EIO', `read ${p}: block ${b} missing after fetch`)
      blockCache.delete(key)
      blockCache.set(key, blk)
      const s = Math.max(offset, b * BLOCK)
      const e = Math.min(end, (b + 1) * BLOCK)
      out.set(blk.subarray(s - b * BLOCK, e - b * BLOCK), s - offset)
    }
    note('block', want)
    return out
  }

  // ---- writable overlay ----
  const files = new Map()   // path -> { data, mode, ino, dev?, mtimeMs }
  const links = new Map()   // path -> { target, ino }
  const dirs = new Map()    // path -> { mode, ino, mtimeMs }
  const deleted = new Set()
  const meta = new Map()    // path -> overrides {mode, mtimeMs, atimeMs}
  let inoSeq = 0x40000000
  const nextIno = () => ++inoSeq
  const now = () => Date.now()

  const parentOf = (p) => p === '/' ? '/' : p.slice(0, p.lastIndexOf('/')) || '/'
  const nameOf = (p) => p.slice(p.lastIndexOf('/') + 1)
  const under = (p, dir) => dir === '/' ? p !== '/' : p === dir || p.startsWith(dir + '/')

  function hiddenByParent(p) {
    for (let q = parentOf(p); q !== '/'; q = parentOf(q)) if (deleted.has(q)) return true
    return false
  }
  function hidden(p) {
    return deleted.has(p) || hiddenByParent(p)
  }
  function fileAttr(p, obj) {
    const m = meta.get(p) || {}
    const t = m.mtimeMs ?? obj.mtimeMs ?? now()
    return {
      type: 'file', size: obj.data.length, mode: m.mode ?? obj.mode ?? 0o644, uid: 0, gid: 0, nlink: 1,
      ino: obj.ino, ...(obj.dev !== undefined ? { dev: obj.dev } : {}),
      atimeMs: m.atimeMs ?? t, mtimeMs: t, ctimeMs: t, version: t,
    }
  }
  function dirAttr(p, obj) {
    const m = meta.get(p) || {}
    const t = m.mtimeMs ?? obj.mtimeMs ?? now()
    return {
      type: 'dir', size: 4096, mode: m.mode ?? obj.mode ?? 0o755, uid: 0, gid: 0, nlink: 2,
      ino: obj.ino, atimeMs: m.atimeMs ?? t, mtimeMs: t, ctimeMs: t, version: t,
    }
  }
  function linkAttr(p, link) {
    const t = now()
    return {
      type: 'symlink', size: link.target.length, mode: 0o777, uid: 0, gid: 0, nlink: 1,
      ino: link.ino, atimeMs: t, mtimeMs: t, ctimeMs: t, version: t, target: link.target,
    }
  }
  function overlayStat(p) {
    if (files.has(p)) return fileAttr(p, files.get(p))
    if (links.has(p)) return linkAttr(p, links.get(p))
    if (dirs.has(p)) return dirAttr(p, dirs.get(p))
    return null
  }
  async function loadBaseForWrite(p) {
    const o = overlayStat(p)
    if (o) {
      if (o.type === 'dir') throw err('EISDIR')
      if (o.type === 'symlink') throw err('EINVAL')
      return files.get(p)
    }
    const a = await serverStat(p)
    if (a.type === 'dir') throw err('EISDIR')
    if (a.type === 'symlink') throw err('EINVAL')
    let data
    if (a.size === 0) data = new Uint8Array(0)
    else {
      const chunks = []
      let total = 0
      for (let off = 0; off < a.size; off += MAX_RUN) {
        const d = await fetchRange(p, off, Math.min(MAX_RUN, a.size - off))
        chunks.push(d)
        total += d.length
        if (d.length === 0) break
      }
      data = new Uint8Array(total)
      let at = 0
      for (const c of chunks) { data.set(c, at); at += c.length }
    }
    const obj = { data, mode: a.mode, ino: a.ino || nextIno(), dev: a.dev, mtimeMs: a.mtimeMs }
    files.set(p, obj)
    deleted.delete(p)
    return obj
  }

  function fileHandle(p, obj) {
    const getObj = () => files.get(p) || obj
    return {
      getattr: async () => fileAttr(p, getObj()),
      read: async (offset, length) => {
        const d = getObj().data
        const s = Math.min(offset, d.length)
        return d.subarray(s, Math.min(d.length, s + length))
      },
      write: async (offset, data) => {
        if (!writable) throw err('EROFS')
        const o = getObj()
        if (offset + data.length > o.data.length) {
          const n = new Uint8Array(Math.max(offset + data.length, o.data.length + (o.data.length >> 1), 4096))
          n.set(o.data)
          o.data = n
        }
        o.data.set(data, offset)
        o.mtimeMs = now()
        return data.length
      },
      setattr: async (a) => {
        if (a.size !== undefined) {
          const o = getObj()
          const n = new Uint8Array(a.size)
          n.set(o.data.subarray(0, Math.min(o.data.length, a.size)))
          o.data = n
          o.mtimeMs = now()
        }
        if (a.mode !== undefined || a.mtimeMs !== undefined || a.atimeMs !== undefined) {
          const m = meta.get(p) || {}
          if (a.mode !== undefined) m.mode = a.mode
          if (a.mtimeMs !== undefined) m.mtimeMs = a.mtimeMs
          if (a.atimeMs !== undefined) m.atimeMs = a.atimeMs
          meta.set(p, m)
        }
      },
      fsync: async () => {},
      close: async () => {},
    }
  }
  function baseReadHandle(p, a) {
    return {
      getattr: async () => fs.getattr(p),
      read: async (offset, length) => {
        if (files.has(p)) {
          const d = files.get(p).data
          return d.subarray(Math.min(offset, d.length), Math.min(d.length, offset + length))
        }
        return readBase(p, a.size, offset, length)
      },
      close: async () => {},
    }
  }

  const fs = {
    root,
    async getattr(p) {
      if (writable) {
        if (hidden(p)) throw err('ENOENT')
        const o = overlayStat(p)
        if (o) return o
      }
      const a = await serverStat(p)
      const m = writable ? meta.get(p) : null
      return m ? { ...a, ...m } : { ...a }
    },
    async readdir(p) {
      if (writable && hidden(p)) throw err('ENOENT')
      let entries = []
      let baseDir = false
      try {
        entries = (await serverList(p)).slice()
        baseDir = true
      } catch (e) {
        if (!(writable && dirs.has(p))) throw e
      }
      if (writable) {
        if (baseDir) {
          const a = await serverStat(p).catch(() => null)
          if (a && a.type !== 'dir') throw err('ENOTDIR')
        }
        const seen = new Map(entries.map((e) => [e.name, e]))
        const add = (name, type, ino) => {
          if (!seen.has(name)) seen.set(name, { name, type, ino })
        }
        for (const [fp, obj] of files) if (parentOf(fp) === p && !deleted.has(fp)) add(nameOf(fp), 'file', obj.ino)
        for (const [lp, lk] of links) if (parentOf(lp) === p && !deleted.has(lp)) add(nameOf(lp), 'symlink', lk.ino)
        for (const [dp, obj] of dirs) if (parentOf(dp) === p && dp !== p && !deleted.has(dp)) add(nameOf(dp), 'dir', obj.ino)
        entries = [...seen.values()].filter((e) => !deleted.has(p === '/' ? '/' + e.name : p + '/' + e.name))
      }
      return entries
    },
    async readlink(p) {
      if (writable) {
        if (hidden(p)) throw err('ENOENT')
        if (links.has(p)) return links.get(p).target
      }
      const cached = statCache.get(p)
      if (cached && cached.type === 'symlink' && cached.target !== undefined) return cached.target
      const a = await j(`/fs/readlink?root=${root}&path=${enc(p)}`)
      if (a.error) throw err(a.error, `${p}: ${a.error}`)
      if (a.target === undefined) throw err('EINVAL')
      const cur = statCache.get(p)
      if (cur) cur.target = a.target
      return a.target
    },
    async open(p, flags = {}) {
      const write = !!flags.write
      if (write) {
        if (!writable) throw err('EROFS')
        if (hiddenByParent(p)) throw err('ENOENT')
        let obj
        if (deleted.has(p)) {
          if (!flags.create) throw err('ENOENT')
          deleted.delete(p)
          obj = { data: new Uint8Array(0), mode: 0o644, ino: nextIno(), mtimeMs: now() }
          files.set(p, obj)
        } else if (flags.create && !overlayStat(p)) {
          let exists = false
          try { await serverStat(p); exists = true } catch {}
          if (exists) {
            obj = await loadBaseForWrite(p)
          } else {
            obj = { data: new Uint8Array(0), mode: 0o644, ino: nextIno(), mtimeMs: now() }
            files.set(p, obj)
          }
        } else {
          obj = await loadBaseForWrite(p)
        }
        if (flags.truncate) {
          obj = { ...obj, data: new Uint8Array(0), mtimeMs: now() }
          files.set(p, obj)
        }
        return fileHandle(p, obj)
      }
      if (writable) {
        if (hidden(p)) throw err('ENOENT')
        if (files.has(p)) return fileHandle(p, files.get(p))
        if (links.has(p)) throw err('ELOOP')
      }
      const a = await serverStat(p)
      if (a.type === 'dir') throw err('EISDIR')
      return baseReadHandle(p, a)
    },
    async create(p, mode) {
      if (!writable) throw err('EROFS')
      if (hiddenByParent(p)) throw err('ENOENT')
      if (!deleted.has(p)) {
        if (overlayStat(p)) throw err('EEXIST')
        try { await serverStat(p); throw err('EEXIST') } catch (e) { if (e.code === 'EEXIST') throw e }
      }
      deleted.delete(p)
      const obj = { data: new Uint8Array(0), mode: mode ?? 0o644, ino: nextIno(), mtimeMs: now() }
      files.set(p, obj)
      return fileHandle(p, obj)
    },
    async mkdir(p, mode) {
      if (!writable) throw err('EROFS')
      if (hiddenByParent(p)) throw err('ENOENT')
      if (!deleted.has(p)) {
        if (overlayStat(p)) throw err('EEXIST')
        try { await serverStat(p); throw err('EEXIST') } catch (e) { if (e.code === 'EEXIST') throw e }
      }
      deleted.delete(p)
      dirs.set(p, { mode: mode ?? 0o755, ino: nextIno(), mtimeMs: now() })
    },
    async symlink(p, target) {
      if (!writable) throw err('EROFS')
      if (hiddenByParent(p)) throw err('ENOENT')
      if (!deleted.has(p)) {
        if (overlayStat(p)) throw err('EEXIST')
        try { await serverStat(p); throw err('EEXIST') } catch (e) { if (e.code === 'EEXIST') throw e }
      }
      deleted.delete(p)
      links.set(p, { target, ino: nextIno() })
    },
    async remove(p, isDir) {
      if (!writable) throw err('EROFS')
      if (hidden(p)) throw err('ENOENT')
      if (isDir) {
        let baseDir = false
        try { const a = await serverStat(p); if (a.type === 'dir') baseDir = true } catch {}
        if (!baseDir && !dirs.has(p)) throw err('ENOENT')
        for (const fp of files.keys()) if (fp.startsWith(p + '/')) throw err('ENOTEMPTY')
        for (const lp of links.keys()) if (lp.startsWith(p + '/')) throw err('ENOTEMPTY')
        for (const dp of dirs.keys()) if (dp.startsWith(p + '/')) throw err('ENOTEMPTY')
        if (baseDir) {
          const ents = await serverList(p).catch(() => [])
          if (ents.length) throw err('ENOTEMPTY')
        }
        dirs.delete(p)
        deleted.add(p)
      } else {
        if (files.has(p)) { files.delete(p); deleted.add(p); return }
        if (links.has(p)) { links.delete(p); deleted.add(p); return }
        const a = await serverStat(p)
        if (a.type === 'dir') throw err('EISDIR')
        deleted.add(p)
      }
    },
    async rename(from, to) {
      if (!writable) throw err('EROFS')
      if (hidden(from)) throw err('ENOENT')
      const fo = overlayStat(from)
      if (fo) {
        if (files.has(from)) {
          const obj = files.get(from); files.delete(from); files.set(to, obj)
        } else if (links.has(from)) {
          const lk = links.get(from); links.delete(from); links.set(to, lk)
        } else if (dirs.has(from)) {
          const obj = dirs.get(from); dirs.delete(from); dirs.set(to, obj)
          for (const [fp, fobj] of [...files]) if (fp.startsWith(from + '/')) { files.delete(fp); files.set(to + fp.slice(from.length), fobj) }
          for (const [lp, lk] of [...links]) if (lp.startsWith(from + '/')) { links.delete(lp); links.set(to + lp.slice(from.length), lk) }
          for (const [dp, dobj] of [...dirs]) if (dp.startsWith(from + '/')) { dirs.delete(dp); dirs.set(to + dp.slice(from.length), dobj) }
        }
        deleted.delete(to)
        return
      }
      const a = await serverStat(from)
      if (a.type === 'dir') throw err('EXDEV', 'rename of a base directory')
      const data = await readBase(from, a.size, 0, a.size)
      files.set(to, { data: data.slice(), mode: a.mode, ino: nextIno(), mtimeMs: now() })
      deleted.add(from)
      deleted.delete(to)
    },
    async link(target, p) {
      if (!writable) throw err('EROFS')
      if (hidden(p)) throw err('ENOENT')
      if (overlayStat(p)) throw err('EEXIST')
      try { await serverStat(p); throw err('EEXIST') } catch (e) { if (e.code === 'EEXIST') throw e }
      let src
      if (files.has(target)) src = files.get(target)
      else {
        const a = await serverStat(target)
        if (a.type !== 'file') throw err('EPERM')
        const data = await readBase(target, a.size, 0, a.size)
        src = { data: data.slice(), mode: a.mode, ino: nextIno(), mtimeMs: now() }
      }
      files.set(p, { data: src.data.slice(), mode: src.mode, ino: nextIno(), mtimeMs: now() })
      deleted.delete(p)
    },
    async setattr(p, attr) {
      if (!writable) throw err('EROFS')
      if (hidden(p)) throw err('ENOENT')
      if (attr.size !== undefined) {
        const obj = await loadBaseForWrite(p)
        if (attr.size !== obj.data.length) {
          const n = new Uint8Array(attr.size)
          n.set(obj.data.subarray(0, Math.min(obj.data.length, attr.size)))
          obj.data = n
          obj.mtimeMs = now()
        }
      }
      if (attr.mode !== undefined || attr.mtimeMs !== undefined || attr.atimeMs !== undefined) {
        const m = meta.get(p) || {}
        if (attr.mode !== undefined) m.mode = attr.mode
        if (attr.mtimeMs !== undefined) m.mtimeMs = attr.mtimeMs
        if (attr.atimeMs !== undefined) m.atimeMs = attr.atimeMs
        meta.set(p, m)
      }
    },
    async statfs() {
      return { bsize: 4096, blocks: 4 * 1024 * 1024, bfree: 1024 * 1024, bavail: 1024 * 1024, files: 1000000, ffree: 500000, namelen: 255 }
    },
    async close() {},
    _files: files,
    _deleted: deleted,
    _dirs: dirs,
    _links: links,
    stats() {
      return { files: files.size, dirs: dirs.size, links: links.size, deleted: deleted.size, wholeBytes: cacheBytes, blockBytes, statCache: statCache.size, listCache: listCache.size }
    },
  }
  return fs
}

// Writable 9p file system backed directly by the host workspace tree. Unlike
// makeHttpFs (copy-on-write overlay), every mutation goes through the local
// server's /fs/* POST endpoints so edits made by the in-guest terminal are
// visible to Metro and the host workspace immediately.
export function makeWorkspaceFs({ root = 'workspace' } = {}) {
  const enc = encodeURIComponent
  const err = (code, msg) => Object.assign(new Error(msg || code), { code })
  const qs = (params) => {
    const q = new URLSearchParams({ root })
    for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) q.set(k, String(v))
    return q.toString()
  }
  async function readJson(url) {
    const r = await fetch(url, { cache: 'no-store' })
    if (!r.ok) throw err('EIO', `HTTP ${r.status}`)
    const a = await r.json().catch(() => ({ error: 'EIO' }))
    if (a?.error) throw err(a.error, a.detail || `${url}: ${a.error}`)
    return a
  }
  function mapAttr(a) {
    if (!a || a.error) throw err(a?.error || 'EIO', a?.detail || a?.error)
    const dir = a.type === 'dir'
    const t = a.mtimeMs ?? Date.now()
    return {
      type: a.type,
      size: dir ? 4096 : (a.type === 'symlink' && a.target !== undefined ? a.target.length : (a.size ?? 0)),
      mode: a.mode ?? (dir ? 0o755 : a.type === 'symlink' ? 0o777 : 0o644),
      uid: 1000,
      gid: 1000,
      nlink: a.nlink ?? 1,
      ino: a.ino ?? 0,
      ...(a.dev !== undefined ? { dev: a.dev } : {}),
      atimeMs: a.atimeMs ?? t,
      mtimeMs: t,
      ctimeMs: a.ctimeMs ?? t,
      version: a.version ?? t,
      ...(a.target !== undefined ? { target: a.target } : {}),
    }
  }
  const readRange = async (p, offset, length) => {
    const r = await fetch(`/fs/read?${qs({ path: p, offset, length })}`, { cache: 'no-store' })
    if (!r.ok) throw err('EIO', `read ${p}: HTTP ${r.status}`)
    return new Uint8Array(await r.arrayBuffer())
  }
  const post = async (action, params, body, p) => {
    const r = await fetch(`/fs/${action}?${qs(params)}`, { method: 'POST', body, cache: 'no-store' })
    if (!r.ok) throw err('EIO', `POST ${action}: HTTP ${r.status}`)
    const a = await r.json().catch(() => ({ error: 'EIO' }))
    if (a?.error) throw err(a.error, a.detail || `${p || ''}: ${a.error}`)
    return a
  }

  // Metro's file map issues tens of thousands of stat/readdir/read calls over
  // 9p. The base workspace is served over HTTP, so cache attributes, directory
  // listings (with attrs from /fs/list) and small file reads. Mutations update
  // the cache; the page also exposes invalidate()/fresh reads for host edits.
  const statCache = new Map()
  const listCache = new Map()
  const readCache = new Map()
  const inflightStat = new Map()
  const inflightList = new Map()
  const inflightRead = new Map()
  const READ_CACHE_MAX = 128 * 1024 * 1024
  const READ_WHOLE_MAX = 2 * 1024 * 1024
  let readCacheBytes = 0
  const isUnder = (p, prefix) => prefix === '/' || p === prefix || p.startsWith(prefix + '/')
  const parentOf = (p) => p === '/' ? '/' : p.slice(0, p.lastIndexOf('/')) || '/'
  const dropRead = (p) => {
    const old = readCache.get(p)
    if (!old) return
    readCache.delete(p)
    readCacheBytes -= old.data.length
  }
  const putRead = (p, data) => {
    if (data.length > READ_WHOLE_MAX) return data
    dropRead(p)
    readCache.set(p, { data })
    readCacheBytes += data.length
    while (readCacheBytes > READ_CACHE_MAX && readCache.size) {
      const [k, v] = readCache.entries().next().value
      if (k === p) break
      readCache.delete(k)
      readCacheBytes -= v.data.length
    }
    return data
  }
  function invalidate(paths) {
    const list = Array.isArray(paths) ? paths : [paths]
    for (const raw of list) {
      if (!raw) continue
      const p = raw === '/' ? '/' : raw.replace(/\/+$/, '') || '/'
      if (p === '/') {
        statCache.clear(); listCache.clear(); readCache.clear(); readCacheBytes = 0
        continue
      }
      for (const k of [...statCache.keys()]) if (isUnder(k, p)) statCache.delete(k)
      for (const k of [...listCache.keys()]) if (isUnder(k, p)) listCache.delete(k)
      for (const k of [...readCache.keys()]) if (isUnder(k, p)) dropRead(k)
      statCache.delete(p)
      dropRead(p)
      const parent = parentOf(p)
      listCache.delete(parent)
      statCache.delete(parent)
    }
  }
  async function getattr(p, fresh = false) {
    if (!fresh) {
      const hit = statCache.get(p)
      if (hit) return hit
      const pr = inflightStat.get(p)
      if (pr) return pr
    }
    const pr = readJson(`/fs/stat?${qs({ path: p })}`).then((a) => {
      const attr = mapAttr(a)
      statCache.set(p, attr)
      return attr
    })
    if (!fresh) {
      inflightStat.set(p, pr)
      pr.finally(() => { if (inflightStat.get(p) === pr) inflightStat.delete(p) }).catch(() => {})
    }
    return pr
  }
  async function readdir(p, fresh = false) {
    if (!fresh) {
      const hit = listCache.get(p)
      if (hit) return hit
      const pr = inflightList.get(p)
      if (pr) return pr
    }
    const pr = readJson(`/fs/list?${qs({ path: p })}`).then((a) => {
      const base = p === '/' ? '' : p
      const entries = []
      for (const e of a.entries || []) {
        const cp = base + '/' + e.name
        if (!statCache.has(cp) || fresh) statCache.set(cp, mapAttr(e))
        entries.push({ name: e.name, type: e.type, ino: e.ino ?? 0, dev: e.dev })
      }
      listCache.set(p, entries)
      return entries
    })
    if (!fresh) {
      inflightList.set(p, pr)
      pr.finally(() => { if (inflightList.get(p) === pr) inflightList.delete(p) }).catch(() => {})
    }
    return pr
  }
  async function readBase(p, offset, length, attr) {
    const a = attr || await getattr(p)
    if (a.size <= READ_WHOLE_MAX) {
      let hit = readCache.get(p)
      if (!hit) {
        let pr = inflightRead.get(p)
        if (!pr) {
          pr = readRange(p, 0, a.size).then((d) => putRead(p, d))
          inflightRead.set(p, pr)
          pr.finally(() => { if (inflightRead.get(p) === pr) inflightRead.delete(p) }).catch(() => {})
        }
        hit = { data: await pr }
      }
      return hit.data.subarray(offset, Math.min(hit.data.length, offset + length))
    }
    return readRange(p, offset, length)
  }
  const setattrPath = async (p, attr) => {
    const body = {}
    if (attr.size !== undefined) body.size = attr.size
    if (attr.mode !== undefined) body.mode = attr.mode
    if (attr.mtimeMs !== undefined) body.mtimeMs = attr.mtimeMs
    if (attr.atimeMs !== undefined) body.atimeMs = attr.atimeMs
    await post('setattr', { path: p }, new TextEncoder().encode(JSON.stringify(body)), p)
    invalidate(p)
  }
  function writeHandle(p, initialAttr) {
    let cur = initialAttr
    return {
      getattr: async () => (cur = await getattr(p)),
      read: async (offset, length) => readBase(p, offset, length, cur),
      write: async (offset, data) => {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
        const a = await post('write', { path: p, offset }, bytes, p)
        cur = mapAttr(a)
        statCache.set(p, cur)
        dropRead(p)
        return bytes.length
      },
      setattr: async (attr) => {
        await setattrPath(p, attr)
        cur = await getattr(p)
      },
      fsync: async () => {},
      close: async () => {},
    }
  }
  const fs = {
    root,
    async getattr(p) { return await getattr(p) },
    async readdir(p) { return await readdir(p) },
    async readlink(p) {
      const a = await readJson(`/fs/readlink?${qs({ path: p })}`)
      if (a.target === undefined) throw err('EINVAL')
      const cur = statCache.get(p)
      if (cur) cur.target = a.target
      return a.target
    },
    async open(p, flags = {}) {
      const writable = !!flags.write || !!flags.truncate || !!flags.append
      if (writable) {
        let attr = await getattr(p)
        if (attr.type === 'dir') throw err('EISDIR')
        if (flags.truncate) {
          const a = await post('write', { path: p, offset: 0, truncate: 1 }, new Uint8Array(0), p)
          attr = mapAttr(a)
          statCache.set(p, attr)
          dropRead(p)
        }
        return writeHandle(p, attr)
      }
      const attr = await getattr(p)
      if (attr.type === 'dir') throw err('EISDIR')
      return {
        getattr: async () => getattr(p),
        read: async (offset, length) => await readBase(p, offset, length, attr),
        close: async () => {},
      }
    },
    async create(p, mode) {
      const a = await post('create', { path: p, mode: mode ?? 0o644 }, new Uint8Array(0), p)
      invalidate(parentOf(p))
      return writeHandle(p, mapAttr(a))
    },
    async mkdir(p, mode) {
      await post('mkdir', { path: p, mode: mode ?? 0o755 }, new Uint8Array(0), p)
      invalidate(p)
    },
    async symlink(p, target) {
      await post('symlink', { path: p, target }, new Uint8Array(0), p)
      invalidate(p)
    },
    async remove(p, isDir) {
      await post('remove', { path: p, dir: isDir ? 1 : 0 }, new Uint8Array(0), p)
      invalidate(p)
    },
    async rename(from, to) {
      await post('rename', { path: from, to }, new Uint8Array(0), from)
      invalidate([from, to])
    },
    async link(target, p) {
      await post('link', { path: p, target }, new Uint8Array(0), p)
      invalidate(p)
    },
    async setattr(p, attr) {
      await setattrPath(p, attr)
    },
    async statfs() {
      return { bsize: 4096, blocks: 4 * 1024 * 1024, bfree: 1024 * 1024, bavail: 1024 * 1024, files: 1000000, ffree: 500000, namelen: 255 }
    },
    async close() {},
  }
  // Fresh reads bypass the cache for the page's workspace-change poller;
  // invalidate() drops cached metadata/data for changed paths so Metro sees
  // edits made on the host.
  fs.invalidate = invalidate
  fs.freshStat = (p) => getattr(p, true)
  fs.freshList = (p) => readdir(p, true)
  fs.freshRead = async (p, offset = 0, length = undefined) => {
    const a = await getattr(p, true)
    const len = length === undefined ? a.size : length
    const data = await readRange(p, offset, len)
    if (offset === 0 && data.length <= READ_WHOLE_MAX) putRead(p, data)
    return data
  }
  fs.cacheStats = () => ({ stat: statCache.size, list: listCache.size, read: readCache.size, readBytes: readCacheBytes })
  return fs
}
