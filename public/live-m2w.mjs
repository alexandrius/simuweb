// Browser-side host for the guest's metal2webgpu (m2w) stack: listens on
// AF_VSOCK port 1019, maps the guest's exported arena PFNs into guest RAM, and
// replays the guest's Metal batches on WebGPU. For a restored warm snapshot the
// saved host GPU state (sidecar from the snapshot's Deno/WebGPU run) is loaded
// into the fresh WebGPU device before the guest reconnects.
import { createGpu } from './m2w/gpu.mjs'
import { parseGpuStateFile } from './m2w/statefile.mjs'

export async function loadLiveM2wAssets(log = () => {}) {
  const [wasmR, stateR] = await Promise.all([
    fetch('/m2w/airwgsl_js.wasm'),
    fetch('/live/m2wgpu', { cache: 'no-store' }),
  ])
  if (!wasmR.ok) throw new Error(`m2w: airwgsl wasm HTTP ${wasmR.status}`)
  const wasm = new Uint8Array(await wasmR.arrayBuffer())
  let savedState = null
  if (stateR.ok) {
    savedState = new Uint8Array(await stateR.arrayBuffer())
    log(`[m2w] saved GPU state: ${savedState.length} bytes`)
  } else {
    log(`[m2w] no saved GPU state sidecar (HTTP ${stateR.status})`)
  }
  return { wasm, savedState }
}

export function startLiveM2w({ vm, memory, assets, log = () => {}, env = {} }) {
  const state = {
    ready: false, error: null, batches: 0, conns: 0, g: null, logs: [],
    savedState: assets.savedState?.length ?? 0,
  }
  const map = { base: 0, size: 0, pfns: null, ram: new Uint8Array(memory) }
  const readExact = async (reader, n) => {
    const out = new Uint8Array(n); let at = 0
    while (at < n) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`m2w: eof at ${at}/${n}`)
      const take = Math.min(n - at, value.length)
      out.set(value.subarray(0, take), at); at += take
      if (take < value.length) throw new Error('m2w: unexpected extra bytes')
    }
    return out
  }
  const mem = {
    read: (h, n) => {
      let off = h - map.base
      if (off < 0 || off + n > map.size) throw new Error(`m2w: read out of arena ${h.toString(16)}+${n}`)
      const out = new Uint8Array(n); let pos = 0
      while (pos < n) {
        const page = Math.floor(off / 4096), inPage = off % 4096, chunk = Math.min(n - pos, 4096 - inPage)
        const pfn = map.pfns?.[page]; if (pfn === undefined) throw new Error('m2w: missing pfn ' + page)
        out.set(map.ram.subarray(pfn * 4096 + inPage, pfn * 4096 + inPage + chunk), pos)
        off += chunk; pos += chunk
      }
      return out
    },
    write: (h, bytes) => {
      let off = h - map.base
      if (off < 0 || off + bytes.length > map.size) throw new Error(`m2w: write out of arena ${h.toString(16)}+${bytes.length}`)
      let pos = 0
      while (pos < bytes.length) {
        const page = Math.floor(off / 4096), inPage = off % 4096, chunk = Math.min(bytes.length - pos, 4096 - inPage)
        const pfn = map.pfns?.[page]; if (pfn === undefined) throw new Error('m2w: missing pfn ' + page)
        map.ram.set(bytes.subarray(pos, pos + chunk), pfn * 4096 + inPage)
        off += chunk; pos += chunk
      }
    },
    readU32: (h) => new DataView(mem.read(h, 4).buffer).getUint32(0, true),
    readU64: (h) => new DataView(mem.read(h, 8).buffer).getBigUint64(0, true),
    writeU64: (h, v) => { const b = new ArrayBuffer(8); new DataView(b).setBigUint64(0, BigInt(v), true); mem.write(h, new Uint8Array(b)) },
  }
  let connSeq = 0
  let activeConn = 0
  state.listener = vm.vsock.listen(1019, async (conn) => {
    const myConn = ++connSeq
    state.conns = myConn
    activeConn = myConn
    let registered = false
    try {
      const reader = conn.readable.getReader()
      const hdr = await readExact(reader, 32)
      const dv = new DataView(hdr.buffer)
      const magic = dv.getUint32(0, true), version = dv.getUint32(4, true)
      const arenaBase = dv.getBigUint64(8, true), arenaSize = dv.getBigUint64(16, true), npages = dv.getUint32(24, true)
      if (magic !== 0x4d325247 || version !== 1) throw new Error('m2w: bad registration header')
      const pfnBytes = await readExact(reader, npages * 4)
      map.base = Number(arenaBase); map.size = Number(arenaSize)
      map.pfns = new Uint32Array(pfnBytes.buffer, pfnBytes.byteOffset, npages)
      registered = true
      let g = state.g
      if (!g) {
        g = await createGpu({
          gpu: navigator.gpu, mem, airwgsl: assets.wasm,
          log: (s) => { state.logs.push(s); log('[gpu] ' + s) },
          env,
        })
        state.g = g
        if (assets.savedState?.length) {
          const saved = parseGpuStateFile(assets.savedState)
          const r = await g.load({ json: saved.json, blob: saved.blob })
          log(`[m2w] loaded saved GPU state in ${Math.round(r?.ms ?? 0)} ms`)
        } else {
          g.submit(BigInt(map.base), BigInt(map.size), 0n, 2n)
        }
      }
      state.ready = true
      if (activeConn === myConn) state.error = null
      log(`[m2w] ready arena=${(map.size / 1048576).toFixed(0)} MiB pages=${npages} conns=${state.conns}`)
      for (;;) {
        const db = await readExact(reader, 40)
        const d = new DataView(db.buffer)
        if (d.getUint32(0, true) !== 1) throw new Error('m2w: bad doorbell')
        const arena = d.getBigUint64(8, true), h = d.getBigUint64(16, true), len = d.getBigUint64(24, true), seq = d.getBigUint64(32, true)
        state.batches++
        g.submit(h, len, arena, seq)
      }
    } catch (e) {
      // Restoring a snapshot can leave a stale vsock connection from the saved
      // machine; m2w_server immediately reconnects with a fresh registration
      // after SIGUSR1. Only report an error if this is still the active link.
      if (activeConn !== myConn) {
        log(`[m2w] stale connection ${myConn} closed: ` + String(e?.message || e))
        return
      }
      if (!registered && /^m2w: eof at 0\//.test(String(e?.message || e))) {
        log(`[m2w] empty pre-registration connection ${myConn}`)
        return
      }
      if (!state.error) state.error = String(e?.stack || e)
      log('[m2w] connection error: ' + String(e?.message || e))
    }
  })
  state.report = () => ({
    ready: state.ready, error: state.error, batches: state.batches, conns: state.conns,
    logs: state.logs.slice(-20), stats: state.g?.stats, gpu: state.g?.report?.().slice(-2000),
  })
  return state
}
