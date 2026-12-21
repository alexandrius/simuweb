/**
 * A tiny writable-overlay 9p filesystem for the browser runtime.
 * Reads come from the dev server's lazy HTTP FS; writes stay in memory so the
 * guest can create the simfb ring and the tap control files without touching
 * the repository.
 */
export interface BrowserFs {
  mem: Map<string, Uint8Array>
  getattr(path: string): Promise<any>
  readlink(path: string): Promise<string>
  readdir(path: string): Promise<any[]>
  open(path: string, flags?: any): Promise<any>
  create(path: string, mode?: number): Promise<any>
  mkdir(path: string): Promise<void>
  unlink(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  setattr(path: string, attr: any): Promise<void>
}

const enc = encodeURIComponent
const fail = (code: string) => Object.assign(new Error(code), { code })

export function makeHttpFs(rootName: string, writable: boolean): BrowserFs {
  const mem = new Map<string, Uint8Array>()
  const dirs = new Set<string>()
  const deleted = new Set<string>()

  const json = async (url: string) => {
    const r = await fetch(url)
    if (!r.ok) throw fail('EIO')
    return r.json()
  }
  const serverStat = async (p: string) => {
    const a = await json(`/fs/stat?root=${rootName}&path=${enc(p)}`)
    if (a.error) throw fail(a.error)
    return a
  }
  const attr = (_p: string, data?: Uint8Array, type = 'file') => ({
    type,
    size: type === 'dir' ? 4096 : data ? data.length : 0,
    mode: type === 'dir' ? 0o755 : 0o644,
    uid: 0, gid: 0, nlink: 1, ino: 1,
    atimeMs: Date.now(), mtimeMs: Date.now(), ctimeMs: Date.now(), version: 0,
  })

  const fs: BrowserFs = {
    mem,
    async getattr(p) {
      if (deleted.has(p)) throw fail('ENOENT')
      if (mem.has(p)) return attr(p, mem.get(p))
      if (dirs.has(p)) return attr(p, undefined, 'dir')
      return { ...(await serverStat(p)) }
    },
    async readlink(p) {
      const a = await json(`/fs/readlink?root=${rootName}&path=${enc(p)}`)
      if (a.error) throw fail(a.error)
      return a.target
    },
    async readdir(p) {
      let entries: any[] = []
      try {
        const a = await json(`/fs/list?root=${rootName}&path=${enc(p)}`)
        if (!a.error) entries = a.entries
      } catch { /* a virtual directory */ }
      const base = p === '/' ? '' : p.replace(/\/$/, '')
      const seen = new Set(entries.map((e) => e.name))
      const add = (full: string, type: string) => {
        if (!full.startsWith(base + '/')) return
        const rest = full.slice(base.length + 1)
        const name = rest.split('/')[0]
        if (!name || seen.has(name)) return
        seen.add(name)
        entries.push({ name, type: rest.includes('/') ? 'dir' : type, ino: 1 })
      }
      for (const [mp] of mem) add(mp, 'file')
      for (const dp of dirs) add(dp, 'dir')
      return entries.filter((e) => !deleted.has((base + '/' + e.name).replace('//', '/')))
    },
    async open(p, flags: any = {}) {
      const write = !!(flags.write || flags.create || flags.truncate)
      if (write && !writable) throw fail('EROFS')
      if (write) {
        if (flags.create || flags.truncate || !mem.has(p)) mem.set(p, new Uint8Array(0))
        return {
          getattr: async () => attr(p, mem.get(p)),
          read: async (off: number, len: number) => {
            const d = mem.get(p) || new Uint8Array(0)
            return d.subarray(Math.min(off, d.length), Math.min(off + len, d.length))
          },
          write: async (off: number, bytes: Uint8Array) => {
            let d = mem.get(p) || new Uint8Array(0)
            if (off + bytes.length > d.length) {
              const n = new Uint8Array(off + bytes.length)
              n.set(d); d = n; mem.set(p, d)
            }
            d.set(bytes, off)
            return bytes.length
          },
          setattr: async (a: any) => {
            if (a.size !== undefined) {
              const d = mem.get(p) || new Uint8Array(0)
              const n = new Uint8Array(a.size)
              n.set(d.subarray(0, Math.min(d.length, a.size)))
              mem.set(p, n)
            }
          },
        }
      }
      if (mem.has(p)) {
        const d = mem.get(p)!
        return {
          getattr: async () => attr(p, d),
          read: async (o: number, l: number) => d.subarray(Math.min(o, d.length), Math.min(o + l, d.length)),
        }
      }
      await serverStat(p)
      return {
        getattr: () => fs.getattr(p),
        read: async (offset: number, length: number) => {
          const r = await fetch(`/fs/read?root=${rootName}&path=${enc(p)}&offset=${offset}&length=${length}`)
          if (!r.ok) throw fail('EIO')
          return new Uint8Array(await r.arrayBuffer())
        },
      }
    },
    async create(p) {
      if (!writable) throw fail('EROFS')
      mem.set(p, new Uint8Array(0))
      return fs.open(p, { write: true })
    },
    async mkdir(p) {
      if (!writable) throw fail('EROFS')
      dirs.add(p)
    },
    async unlink(p) {
      if (!writable) throw fail('EROFS')
      mem.delete(p)
      deleted.add(p)
    },
    async rename(from, to) {
      if (!writable) throw fail('EROFS')
      const d = mem.get(from)
      if (d) { mem.set(to, d); mem.delete(from) }
    },
    async setattr(p, a) {
      if (a && a.size !== undefined) {
        const d = mem.get(p) || new Uint8Array(0)
        const n = new Uint8Array(a.size)
        n.set(d.subarray(0, Math.min(d.length, a.size)))
        mem.set(p, n)
      }
    },
  }
  return fs
}
