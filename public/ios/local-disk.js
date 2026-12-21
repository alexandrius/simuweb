// File-backed reads and a writable, session-only overlay. No NAND preload.
export function mountLocalDisks(module, files, {cacheBytes = 0} = {}) {
  if (!Number.isSafeInteger(cacheBytes) || cacheBytes < 0 || cacheBytes > 512 * 1024 * 1024) throw Error('Invalid local disk cache size')
  const { FS, WORKERFS } = module
  FS.mkdir('/firmware')
  FS.mount(WORKERFS, { blobs: files.map(({ name, file }) => ({ name, data: file })) }, '/firmware')
  const mount = FS.lookupPath('/firmware').node.mount
  const pageSize = 65536
  const reader = new FileReaderSync()
  const readCache = new Map()
  const cachePages = Math.floor(cacheBytes / pageSize)
  const stats = {reads:0,hits:0,misses:0,evictions:0,sourceBytes:0,directReads:0}
  module.simuwebDiskCache = {stats, get bytes() {return readCache.size * pageSize}}
  for (const { name } of files) {
    const node = FS.lookupPath(`/firmware/${name}`).node
    // WORKERFS creates children before FS.mount attaches the root's mount.
    // Asyncify's fd_sync needs that mount even for a memory-only overlay.
    node.mount = mount
    const pages = new Map()
    const baseRead = node.stream_ops.read
    const sourcePage = start => {
      const key = `${name}:${start}`
      let page = readCache.get(key)
      stats.reads++
      if (page) {
        stats.hits++
        readCache.delete(key)
      } else {
        stats.misses++
        const data = new Uint8Array(reader.readAsArrayBuffer(node.contents.slice(start, start + pageSize)))
        stats.sourceBytes += data.length
        page = new Uint8Array(pageSize)
        page.set(data)
      }
      if (cachePages) {
        readCache.set(key, page)
        if (readCache.size > cachePages) {
          readCache.delete(readCache.keys().next().value)
          stats.evictions++
        }
      }
      return page
    }
    node.stream_ops = {
      ...node.stream_ops,
      read(stream, buffer, offset, length, position) {
        length = Math.min(length, Math.max(0, node.size - position))
        if (!length) return 0
        // Keep large sequential firmware reads as one FileReader call. Cache
        // the small block reads where fetching a neighboring page saves IPC.
        const useCache = cachePages && length <= pageSize
        if (!useCache) {
          buffer.fill(0, offset, offset + length)
          baseRead(stream, buffer, offset, length, position)
          stats.directReads++
          stats.sourceBytes += length
        }
        for (let start = Math.floor(position / pageSize) * pageSize; start < position + length; start += pageSize) {
          const page = pages.get(start) || (useCache ? sourcePage(start) : null)
          if (!page) continue
          const from = Math.max(position, start)
          const to = Math.min(position + length, start + pageSize)
          buffer.set(page.subarray(from - start, to - start), offset + from - position)
        }
        return length
      },
      write(stream, buffer, offset, length, position) {
        if (position < 0 || !Number.isSafeInteger(position + length)) throw new FS.ErrnoError(28)
        for (let done = 0; done < length;) {
          const at = position + done
          const start = Math.floor(at / pageSize) * pageSize
          let page = pages.get(start)
          if (!page) {
            // Transfer ownership out of the read cache. An overlay page must
            // survive cache eviction, and no read returns the cached array.
            const key = `${name}:${start}`
            page = readCache.get(key)
            if (page) readCache.delete(key)
            else {
              page = new Uint8Array(pageSize)
              const bytes = new Uint8Array(reader.readAsArrayBuffer(node.contents.slice(start, start + pageSize)))
              page.set(bytes)
              stats.sourceBytes += bytes.length
            }
            pages.set(start, page)
          }
          const size = Math.min(length - done, pageSize - (at - start))
          page.set(buffer.subarray(offset + done, offset + done + size), at - start)
          done += size
        }
        node.size = Math.max(node.size, position + length)
        node.timestamp = Date.now()
        return length
      },
    }
    node.node_ops = {
      ...node.node_ops,
      setattr(target, attr) {
        if (attr.mode !== undefined) target.mode = attr.mode
        if (attr.timestamp !== undefined) target.timestamp = attr.timestamp
        if (attr.size !== undefined) {
          // Disk image users should open without O_TRUNC; reject accidental truncation.
          if (attr.size !== target.size) throw new FS.ErrnoError(63)
        }
      },
    }
  }
}
