// Reuse immutable compiled TCG code across QEMU's shorter-lived instance cache.
// Only the generated shared-memory modules exporting `start` are eligible.
function simuwebInstallModuleCache(scope = globalThis, options = {}) {
  const prior = scope.__simuwebWasmModuleCache
  if (prior?.active && prior.version === 1) return prior
  const nativeModule = scope.WebAssembly.Module
  const maxEntries = options.maxEntries ?? 60000
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024
  const maxModuleBytes = options.maxModuleBytes ?? 1024 * 1024
  const cache = new Map()
  const counters = { calls: 0, hits: 0, misses: 0, evictions: 0 }
  let entries = 0, bytes = 0, proxy
  let overlapCore = null
  const overlapSample = []
  let peer = null
  let peerPort = null
  const peerEntryLimit = 4096
  const peerByteLimit = 4 * 1024 * 1024
  const peerModuleLimit = 16 * 1024
  const peerBatchSize = 32

  function eligible(data) {
    if (data.length < 8 || data[0] !== 0 || data[1] !== 97 ||
        data[2] !== 115 || data[3] !== 109 || data[4] !== 1 ||
        data[5] || data[6] || data[7]) return false
    let at = 8, sharedBuffer = false, startExport = false
    const number = () => {
      let value = 0, shift = 0
      for (let n = 0; n < 5 && at < data.length; n++, shift += 7) {
        const b = data[at++]
        value += (b & 127) * 2 ** shift
        if (!(b & 128)) return value
      }
      throw new Error('Invalid module section')
    }
    const name = () => {
      const n = number(), end = at + n
      if (end > data.length) throw new Error('Invalid module name')
      let result = ''
      for (; at < end; at++) result += String.fromCharCode(data[at])
      return result
    }
    try {
      while (at < data.length) {
        const id = data[at++], size = number(), end = at + size
        if (end > data.length) return false
        if (id === 2) {
          const count = number()
          for (let i = 0; i < count; i++) {
            const module = name(), field = name(), kind = data[at++]
            if (kind === 0) number()
            else if (kind === 2) {
              const flags = number()
              number()
              if (flags & 1) number()
              if (module === 'env' && field === 'buffer' && (flags & 2)) sharedBuffer = true
            } else return false
            if (at > end) return false
          }
        } else if (id === 7) {
          const count = number()
          if (count !== 1 || name() !== 'start' || data[at++] !== 0) return false
          number()
          startExport = at === end
        }
        if (id >= 10) break
        at = end
      }
    } catch { return false }
    return sharedBuffer && startExport
  }

  function hash(data) {
    let h = 2166136261
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    let at = 0
    for (; at + 4 <= data.length; at += 4) h = Math.imul(h ^ view.getUint32(at, true), 16777619) >>> 0
    for (; at < data.length; at++) h = Math.imul(h ^ data[at], 16777619) >>> 0
    return h
  }
  const equal = (a, b) => {
    if (a.length !== b.length) return false
    const av = new DataView(a.buffer, a.byteOffset, a.byteLength)
    const bv = new DataView(b.buffer, b.byteOffset, b.byteLength)
    let at = 0
    for (; at + 4 <= a.length; at += 4) if (av.getUint32(at, true) !== bv.getUint32(at, true)) return false
    for (; at < a.length; at++) if (a[at] !== b[at]) return false
    return true
  }
  const trace = () => {
    if (scope.__simuwebModuleCacheTrace && (counters.hits === 1 || counters.calls % 256 === 0)) {
      scope.console.log(`WASM_MODULE_CACHE calls=${counters.calls} hits=${counters.hits} misses=${counters.misses} entries=${entries}`)
    }
  }
  function recordOverlap(data, primary, key) {
    // The sampling decision depends on the bytes, so peers select the same blocks.
    if (((primary ^ (primary >>> 16)) & 63) !== 0) return
    let secondary = 0x9e3779b9
    for (const byte of data) secondary = Math.imul(secondary ^ byte, 0x85ebca6b) >>> 0
    overlapSample.push(`${key}:${secondary}`)
  }
  function remember(key, bucket, entry) {
    if (maxEntries <= 0 || entry.data.length > maxBytes) return
    const list = bucket || []
    list.push(entry)
    cache.delete(key)
    cache.set(key, list)
    entries++
    bytes += entry.data.length
    while (entries > maxEntries || bytes > maxBytes) {
      const oldest = cache.keys().next().value
      for (const evicted of cache.get(oldest)) {
        entries--
        bytes -= evicted.data.length
        counters.evictions++
      }
      cache.delete(oldest)
    }
  }
  function receivePeerModules({ data: batch }) {
    if (!peer || !Array.isArray(batch) || batch.length > peerBatchSize) return
    for (const entry of batch) {
      if (!(entry?.data instanceof Uint8Array) || !(entry.data.buffer instanceof ArrayBuffer) ||
          entry.data.length > peerModuleLimit ||
          !(entry.module instanceof nativeModule)) continue
      peer.received++
      const key = `${entry.data.length}:${hash(entry.data)}`
      const bucket = peer.inbox.get(key) || []
      if (bucket.some(item => equal(item.data, entry.data)) ||
          cache.get(key)?.some(item => equal(item.data, entry.data))) continue
      bucket.push(entry)
      peer.inbox.set(key, bucket)
      peer.entries++
      peer.bytes += entry.data.length
      while (peer.entries > peerEntryLimit || peer.bytes > peerByteLimit) {
        const oldest = peer.inbox.keys().next().value
        for (const evicted of peer.inbox.get(oldest)) {
          peer.entries--
          peer.bytes -= evicted.data.length
        }
        peer.inbox.delete(oldest)
      }
    }
  }
  function takePeerModule(key, input) {
    const bucket = peer?.inbox.get(key)
    const index = bucket?.findIndex(entry => equal(input, entry.data)) ?? -1
    if (index < 0) return null
    const [entry] = bucket.splice(index, 1)
    if (!bucket.length) peer.inbox.delete(key)
    peer.entries--
    peer.bytes -= entry.data.length
    return entry
  }
  function flushPeerModules() {
    if (!peer?.pending.length) return
    const batch = peer.pending.splice(0)
    try {
      peer.port.postMessage(batch)
      peer.sent += batch.length
    } catch {
      peer.errors++
    }
  }
  function publishPeerModule(key, fingerprint, entry) {
    // Limit speculative traffic even when a receiving worker cannot service its queue.
    if (((fingerprint ^ (fingerprint >>> 16)) & 15) !== 0 ||
        entry.data.length > peerModuleLimit || peer.published.has(key) ||
        peer.published.size >= peerEntryLimit || peer.publishedBytes + entry.data.length > peerByteLimit) return
    peer.published.add(key)
    peer.publishedBytes += entry.data.length
    peer.pending.push(entry)
    if (peer.pending.length >= peerBatchSize) flushPeerModules()
  }
  proxy = new Proxy(nativeModule, {
    construct(target, args, newTarget) {
      // Preserve ordinary construction, subclassing and compilation options.
      if (newTarget !== proxy || args.length !== 1 ||
          !(args[0] instanceof Uint8Array) ||
          Object.getPrototypeOf(args[0]) !== Uint8Array.prototype ||
          !(args[0].buffer instanceof ArrayBuffer) ||
          args[0].byteLength > maxModuleBytes) {
        return Reflect.construct(target, args, newTarget)
      }
      const input = args[0], fingerprint = hash(input)
      const key = `${input.length}:${fingerprint}`
      const bucket = cache.get(key)
      if (bucket) {
        for (const entry of bucket) {
          if (equal(entry.data, input)) {
            counters.calls++
            counters.hits++
            cache.delete(key)
            cache.set(key, bucket)
            trace()
            return entry.module
          }
        }
      }
      let entry = peer && takePeerModule(key, input)
      if (entry) {
        counters.calls++
        counters.hits++
        peer.hits++
      } else {
        if (!eligible(input)) return Reflect.construct(target, args, newTarget)
        counters.calls++
        const data = input.slice()
        const module = Reflect.construct(target, [data], target)
        entry = { data, module }
        counters.misses++
        if (overlapCore !== null) recordOverlap(data, fingerprint, key)
        if (peer) publishPeerModule(key, fingerprint, entry)
      }
      remember(key, bucket, entry)
      trace()
      return entry.module
    },
  })
  // Emscripten gives each pthread its initial shared runtime in a load message.
  // The browser host can transfer a private port alongside that runtime.
  if (scope.name === 'em-pthread') {
    const readPeerPort = ({ data }) => {
      if (!data?.wasmMemory || !data.wasmModule) return
      peerPort = data.simuwebModulePort ?? null
      scope.removeEventListener('message', readPeerPort, true)
    }
    scope.addEventListener('message', readPeerPort, true)
  }
  const control = {
    version: 1,
    active: true,
    stats: () => ({ ...counters, entries, bytes, maxEntries, maxBytes }),
    enablePeerSharing(port = peerPort) {
      if (peer || !port) return
      try {
        peer = {
          port, inbox: new Map(), entries: 0, bytes: 0,
          published: new Set(), publishedBytes: 0, pending: [],
          sent: 0, received: 0, hits: 0, errors: 0,
        }
        port.onmessage = receivePeerModules
        port.onmessageerror = () => { if (peer) peer.errors++ }
        port.postMessage('ready')
      } catch {
        peer = null
        port.close()
      }
    },
    flushPeerModules,
    peerStats: () => peer && ({
      sent: peer.sent, received: peer.received, hits: peer.hits, errors: peer.errors,
      entries: peer.entries, bytes: peer.bytes,
    }),
    enableOverlap(core) { overlapCore = core },
    flushOverlap() {
      if (!overlapSample.length) return
      scope.console.log(`WASM_JIT_OVERLAP ${JSON.stringify({ core: overlapCore, fingerprints: overlapSample })}`)
      overlapSample.length = 0
    },
    clear() {
      cache.clear()
      entries = 0
      bytes = 0
      if (peer) {
        peer.inbox.clear()
        peer.entries = 0
        peer.bytes = 0
        peer.pending.length = 0
      }
    },
    restore() {
      if (scope.WebAssembly.Module === proxy) scope.WebAssembly.Module = nativeModule
      control.active = false
      overlapCore = null
      overlapSample.length = 0
      peer?.port.close()
      peerPort = null
      peer = null
      control.clear()
    },
  }
  scope.WebAssembly.Module = proxy
  scope.__simuwebWasmModuleCache = control
  return control
}

simuwebInstallModuleCache(globalThis)
