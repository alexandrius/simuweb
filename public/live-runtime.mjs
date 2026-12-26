// Browser-native live simulator runtime: loads the warm iOS snapshot metadata,
// spawns the patched unkernel worker, restores the snapshot straight into the
// worker's WebAssembly.Memory, and exposes the guest RAM SharedArrayBuffer so
// the page can read the real SimFramebuffer ring (and later other state).
import { createKernelOn } from './unkernel/_chunks/core.mjs'

export function createLiveEndpoint(handlers = {}) {
  const url = new URL('./unkernel/live-worker.js', import.meta.url)
  const w = new Worker(url, { type: 'module', name: 'unkernel-live' })
  const listeners = []
  const pending = []
  w.addEventListener('message', (e) => {
    const d = e.data
    if (d && d.t === 'started' && d.memory) {
      try { handlers.onMemory?.(d.memory) } catch (err) { console.error(err) }
    }
    if (listeners.length) for (const l of listeners) l.message(d)
    else pending.push(d)
  })
  w.addEventListener('messageerror', () => {
    for (const l of listeners) l.error(new Error('kernel worker messageerror'))
  })
  w.addEventListener('error', (e) => {
    e.preventDefault()
    for (const l of listeners) l.error(new Error(e.message || 'kernel worker failed to start'))
  })
  return {
    post(msg, transfer) { w.postMessage(msg, transfer ?? []) },
    listen(h) {
      listeners.push(h)
      for (const d of pending.splice(0)) h.message(d)
    },
    terminate() { w.terminate() },
  }
}

export async function loadSnapshotMeta(url = '/live/snapshot') {
  const r = await fetch(url, { headers: { range: 'bytes=0-1048575' }, cache: 'no-store' })
  if (r.status !== 206) throw new Error(`snapshot range request: HTTP ${r.status}`)
  const cr = r.headers.get('content-range')
  const m = cr && /\/(\d+)\s*$/.exec(cr)
  if (!m) throw new Error('snapshot response has no content-range total')
  const size = Number(m[1])
  const buf = new Uint8Array(await r.arrayBuffer())
  const magic = new TextDecoder().decode(buf.subarray(0, 8))
  if (magic !== 'KWSNAP1\n') throw new Error('not a KWSNAP1 snapshot')
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const hlen = dv.getUint32(8, true)
  if (12 + hlen > buf.length) throw new Error('snapshot header larger than 1 MiB')
  const header = JSON.parse(new TextDecoder().decode(buf.subarray(12, 12 + hlen)))
  const offset = 12 + hlen + (header.inputBytes || 0)
  return {
    url,
    size,
    header,
    cacheUrl: r.headers.get('x-simuweb-cache-url'),
    chunkSource: { url: new URL(url, location.href).href, offset, chunks: header.chunks },
  }
}

function livePlatform(handlers) {
  return {
    defaultKernel: () => new URL('./unkernel/unkernel.wasm', import.meta.url),
    absoluteUrl: (src) => new URL(src, location.href).href,
    spawnWorker: () => createLiveEndpoint(handlers),
    defaultMemoryMiB: () => 4096,
    defaultMemoryFallbackMiB: [],
    vk: () => ({
      shaderWasm: new URL('./unkernel/kwvk-naga.wasm', import.meta.url),
      load: async () => {
        const [host, shader] = await Promise.all([
          import('./unkernel/_chunks/vk-host.mjs'),
          import('./unkernel/_chunks/vk-shader.mjs'),
        ])
        return { VkRenderer: host.VkRenderer, loadVkShader: shader.loadVkShader }
      },
    }),
  }
}

function defaultWispServers() {
  if (typeof location === 'undefined') return []
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return [`${proto}//${location.host}/live/wisp`]
}

export async function createLiveKernel({
  snapshotUrl = '/live/snapshot',
  distroUrl = '/unkernel/debian.erofs',
  cacheUrl,
  workFs,
  runtimeFs,
  workspaceFs,
  persistFs,
  wispServers,
  vk = true,
  onMemory,
  onLog,
  onProgress,
  onOutput,
}) {
  const meta = await loadSnapshotMeta(snapshotUrl)
  const h = meta.header
  if (!Array.isArray(h.disks) || h.disks.length < 2)
    throw new Error('snapshot header has no distro/cache disk states')
  // A snapshot built with unkernel's kwnet device must be restored with a
  // network device using the same MAC. Browser traffic goes through the
  // same-origin Wisp WebSocket proxy (/live/wisp by default).
  const savedNetMac = h.devices?.network?.mac
  let net
  if (Array.isArray(savedNetMac) && savedNetMac.length === 6) {
    const override = Array.isArray(wispServers) ? wispServers : wispServers ? [wispServers] : []
    const servers = override.filter(Boolean)
    const fallback = defaultWispServers()
    if (!servers.length && fallback.length) servers.push(...fallback)
    net = {
      kind: 'net',
      backend: { kind: 'wisp', servers: servers.length === 1 ? servers[0] : servers },
      mac: savedNetMac.map((b) => Number(b).toString(16).padStart(2, '0')).join(':'),
    }
  }
  const restore = {
    version: h.version,
    fingerprint: h.fingerprint,
    cpus: h.cpus ?? 1,
    memory64: h.memory64,
    memoryBytes: h.memoryBytes,
    freeBytes: h.freeBytes ?? 0,
    monotonicMs: h.monotonicMs,
    consoleSize: h.consoleSize,
    input: new Uint8Array(0),
    disks: h.disks,
    devices: h.devices,
    chunkSource: meta.chunkSource,
  }
  const distro = {
    kind: 'http',
    url: new URL(distroUrl, location.href).href,
    readOnly: true,
    snapshotState: h.disks[0],
  }
  const disks = [{
    kind: 'http',
    url: new URL(cacheUrl ?? meta.cacheUrl ?? '/live/cache.img', location.href).href,
    readOnly: false,
    chunkSize: 1024 * 1024,
    maxRequest: 16 * 1024 * 1024,
    readAhead: 16 * 1024 * 1024,
    snapshotState: h.disks[1],
  }]
  const platform = livePlatform({ onMemory })
  const vm = await createKernelOn(platform, {
    worker: true,
    shared: true,
    cpus: h.cpus ?? 4,
    restore,
    distro,
    disks,
    mounts: {
      '/work': { fs: workFs, readOnly: false },
      '/runtime': { fs: runtimeFs, readOnly: true },
      ...(workspaceFs ? { '/workspace': { fs: workspaceFs, readOnly: false } } : {}),
      ...(persistFs ? { '/persist': { fs: persistFs, readOnly: false } } : {}),
    },
    ...(net ? { net } : {}),
    vk,
    onOutput,
    onProgress,
    log: onLog,
  })
  return { vm, meta, header: h, net }
}

// Find the live SimFramebuffer ring header inside guest RAM. The ring is an
// anonymous shared mapping owned by backboardd (mirror mode when /work is 9p);
// its header starts with magic "SFBR", version 2 and the geometry, and every
// publish sets slots[latest].seq to the header seq.
export function findSimfbRing(memory, expect = {}) {
  const u32 = new Uint32Array(memory)
  const MAGIC = 0x52424653 // 'SFBR' bytes 53 46 42 52 (C literal 'RBFS' little-endian)
  const n = u32.length
  let best = null
  // The guest creates the header with mmap, so it starts on a 4 KiB page.
  for (let i = 0; i + 1024 <= n; i += 1024) {
    if (u32[i] !== MAGIC) continue
    const version = u32[i + 1], nslots = u32[i + 2], slotBytes = u32[i + 3]
    const width = u32[i + 4], height = u32[i + 5], stride = u32[i + 6]
    if (version !== 2 || nslots < 2 || nslots > 8) continue
    if (!width || !height || width > 4096 || height > 8192 || stride < width * 4 || stride > width * 8) continue
    if (expect.width && (width !== expect.width || height !== expect.height)) continue
    if (slotBytes < stride * height || slotBytes % 4096 !== 0) continue
    const base = i * 4
    const dv = new DataView(memory, base, 4096)
    const latest = dv.getUint32(40, true)
    if (latest >= nslots) continue
    const seq = Number(dv.getBigUint64(32, true))
    const slotOff = 64 + latest * 32
    const sseq = Number(dv.getBigUint64(slotOff, true))
    const sw = dv.getUint32(slotOff + 16, true)
    const sh = dv.getUint32(slotOff + 20, true)
    const sstride = dv.getUint32(slotOff + 24, true)
    const geometryOk = sw === width && sh === height && sstride === stride
    const valid = geometryOk && (seq === 0 || sseq === seq)
    const cand = { offset: base, version, nslots, slotBytes, width, height, stride, latest, seq, slotSeq: sseq, valid }
    if (!best || (valid && !best.valid) || (valid === best.valid && seq > best.seq)) best = cand
  }
  return best
}

export function readRingHeader(memory, offset) {
  const dv = new DataView(memory, offset, 4096)
  const latest = dv.getUint32(40, true)
  const nslots = dv.getUint32(8, true)
  const slotBytes = dv.getUint32(12, true)
  const width = dv.getUint32(16, true)
  const height = dv.getUint32(20, true)
  const stride = dv.getUint32(24, true)
  return {
    offset, version: dv.getUint32(4, true), nslots, slotBytes, width, height, stride,
    seq: Number(dv.getBigUint64(32, true)), latest,
    slotSeq: Number(dv.getBigUint64(64 + latest * 32, true)),
  }
}
