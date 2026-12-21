import { connectPointerInput } from './pointer-input.js'
import { createDisplayPowerTracker } from './display-power.js'
import { readFramebuffer } from './framebuffer.js'

const status = document.querySelector('#status')
const log = document.querySelector('#log')
const canvas = document.querySelector('#display')
const context = canvas.getContext('2d')
const parameters = new URLSearchParams(location.search)
document.querySelector('#ram-profile').textContent = `${parameters.has('memory64') ? 4 : 2} GiB guest RAM`
let worker, memory, state, traceState, previousFrame = -1
let pointerBits = 32
let traceGeneration = 0
let preboardStarted = false, guestPanicked = false
let displayAwake = null, displayWaking = false
const trackDisplayPower = createDisplayPowerTracker()
function updateDisplayStatus() {
  if (!preboardStarted || guestPanicked || previousFrame <= 2) return
  status.textContent = displayAwake === false
    ? 'iOS display asleep. Press the side button to wake it.'
    : displayWaking ? 'Waking the iOS display…' : 'iOS framebuffer active.'
}
const patterns = {
  kernelcache: /^kernelcache\.release\.iphone12b$/,
  DeviceTree: /^DeviceTree\.no-lcd-notify\.dtb$/,
  trustcache: /\.trustcache\.prefs$/,
  root_hash: /\.root_hash$/,
  nvram: /^nvram$/,
}
for (const id of [2, 3, 4, 6, 7]) patterns[`nvme.${id}`] = new RegExp(`^nvme\\.${id}$`)

document.querySelector('#boot').onclick = () => {
  try {
    if (!crossOriginIsolated) throw new Error('Cross-origin isolation is required. Run the local Vite server.')
    const selected = [...document.querySelector('#firmware').files]
    const nand = document.querySelector('#nand').files[0]
    if (!nand) throw new Error('Choose a prepared NAND image.')
    const files = Object.entries(patterns).map(([name, pattern]) => {
      const matches = selected.filter((file) => pattern.test(file.name))
      if (matches.length !== 1) throw new Error(`Choose exactly one firmware file for ${name}.`)
      return { name, file: matches[0] }
    })
    files.push({ name: 'nvme.1', file: nand })
    const icount = parameters.has('icount') ? Number(parameters.get('icount')) : null
    const parallel = parameters.has('parallel')
    const diskCacheMiB = parameters.has('diskCache') ? Number(parameters.get('diskCache')) : 0
    if (!Number.isInteger(diskCacheMiB) || diskCacheMiB < 0 || diskCacheMiB > 512) throw new Error('Invalid disk cache size.')
    const displayHz = parameters.has('fps') ? Number(parameters.get('fps')) : 60
    if (!Number.isInteger(displayHz) || displayHz < 1 || displayHz > 60) throw new Error('Invalid display refresh rate.')
    const globalCache = parameters.has('globalCache') ? Number(parameters.get('globalCache')) : 0
    if (!Number.isInteger(globalCache) || globalCache < 0 || globalCache > 360000 || (globalCache > 0 && globalCache < 16)) throw new Error('Invalid shared code-cache budget.')
    const jitThreshold = parameters.has('jitThreshold') ? Number(parameters.get('jitThreshold')) : null
    if (icount !== null && (!Number.isInteger(icount) || icount < 0 || icount > 10)) throw new Error('Invalid instruction clock shift.')
    if (parallel && icount !== null) throw new Error('Parallel CPU execution requires omitting icount.')
    if (jitThreshold !== null && (!Number.isInteger(jitThreshold) || jitThreshold < 1 || jitThreshold > 100000)) throw new Error('Invalid JIT threshold.')
    const memory64 = parameters.has('memory64')
    const touch64 = parameters.has('touch')
    const touchVersion = Math.max(1, Math.min(20, Number(parameters.get('touch')) || 1))
    const jitEvictDivisor = parameters.has('jitEvictDivisor') ? Number(parameters.get('jitEvictDivisor')) : null
    if (jitEvictDivisor !== null) {
      if (!memory64 || ![17, 18, 19, 20].includes(touchVersion)) throw new Error('The eviction divisor requires memory64 touch=17 through touch=20.')
      if (!Number.isInteger(jitEvictDivisor) || jitEvictDivisor < 2 || jitEvictDivisor > 128) throw new Error('Invalid JIT eviction divisor. Choose an integer from 2 to 128.')
    }
    const jitProfile = parameters.has('jitProfile')
    if (jitProfile && (!memory64 || ![18, 19, 20].includes(touchVersion))) throw new Error('JIT profiling requires memory64 touch=18 through touch=20.')
    const jitOverlap = parameters.has('jitOverlap')
    if (jitOverlap && (!memory64 || touchVersion !== 19 || !parallel || parameters.has('interpreter'))) {
      throw new Error('JIT overlap sampling requires memory64 touch=19 with parallel CPUs and the JIT enabled.')
    }
    const jitShare = parameters.get('jitShare')
    if (jitShare !== null && (!['on', 'control'].includes(jitShare) || !memory64 ||
        touchVersion !== 20 || !parallel || parameters.has('interpreter'))) {
      throw new Error('Use jitShare=on or jitShare=control with memory64 touch=20, parallel CPUs and the JIT enabled.')
    }
    worker = new Worker(new URL('./ios-worker.js', import.meta.url), { type: 'module' })
    worker.onerror = (event) => { status.textContent = event.message }
    worker.onmessage = ({ data }) => {
      if (data.type === 'memory') {
        memory = data.memory
        state = data.state
        traceState = data.traceState
        pointerBits = data.pointerBits || 32
        document.querySelectorAll('[data-button]').forEach((button) => { button.disabled = false })
        window.__iosMemory = memory
        window.__iosState = state
        window.__iosVsyncRate = data.vsyncState || 0
        window.__iosJitCacheState = data.cacheState || 0
        window.__iosJitGlobalLimitState = data.globalCacheState || 0
        if (data.touchState) {
          window.__iosTouchState = data.touchState
          document.querySelector('#touch-help').hidden = false
          connectPointerInput(canvas, ({ phase, x, y, delay }) => {
            const words = new Uint32Array(memory.buffer, data.touchState)
            if (words[0] !== 1 || words[1] !== 256) return false
            const write = Atomics.load(words, 2)
            if (((write - Atomics.load(words, 3)) >>> 0) >= words[1]) return false
            const at = 6 + (write % words[1]) * 4
            words.set([phase, x, y, delay], at)
            Atomics.store(words, 2, (write + 1) >>> 0)
            return true
          }, () => preboardStarted && previousFrame > 2 && !guestPanicked)
        }
      } else if (data.type === 'status' || data.type === 'error') {
        status.textContent = data.text
      } else {
        log.textContent = (log.textContent + data.text + '\n').slice(-150000)
        log.scrollTop = log.scrollHeight
        const power = trackDisplayPower(data.text)
        if (power !== displayAwake) {
          displayAwake = power
          displayWaking = power === true
          window.__iosDisplayAwake = power
          updateDisplayStatus()
        }
        if (/^panic\(cpu/m.test(data.text)) {
          guestPanicked = true
          status.textContent = 'The guest kernel stopped with a panic. See the serial log below.'
        } else if (!guestPanicked && /Successfully spawned PreBoard/.test(data.text)) {
          preboardStarted = true
          status.textContent = 'PreBoard started. Press the side button to wake the display.'
        } else if (!guestPanicked && !preboardStarted && /Early boot complete/.test(data.text)) {
          status.textContent = 'iOS userspace started. Waiting for the display…'
        }
      }
    }
    const memoryProfile = parameters.get('memory64')
    worker.postMessage({
      type: 'boot', files, memory64, touch64, touchVersion, icount, parallel, diskCacheMiB,
      displayHz, globalCache, jitThreshold, jitEvictDivisor, jitLru: parameters.get('jitLru'),
      jit64: memoryProfile === 'jit', perf64: memoryProfile === 'perf',
      cached64: ['cached', 'fast'].includes(memoryProfile), fast64: memoryProfile === 'fast',
      diagnostic64: memoryProfile === 'diagnostic', traceNvme: parameters.has('traceNvme'),
      traceJit: parameters.has('traceJit'), jitProfile, jitOverlap, jitShare, traceTouch: parameters.has('traceTouch'),
      interpreter: parameters.has('interpreter'), extendedNvmeTimeout: !parameters.has('standardNvmeTimeout'),
    })
    document.querySelector('#boot').disabled = true
    status.textContent = 'Loading the WebAssembly runtime…'
  } catch (error) { status.textContent = error.message }
}

function buttonEvent(button, down) {
  if (!memory) return
  const words = new Uint32Array(memory.buffer, state, 136)
  const write = Atomics.load(words, 6)
  if (((write - Atomics.load(words, 7)) >>> 0) >= 64) return
  const slot = 8 + (write % 64) * 2
  words[slot] = button
  words[slot + 1] = down ? 1 : 0
  Atomics.store(words, 6, (write + 1) >>> 0)
}
document.querySelectorAll('[data-button]').forEach((button) => {
  button.onclick = () => {
    buttonEvent(Number(button.dataset.button), true)
    setTimeout(() => buttonEvent(Number(button.dataset.button), false), 100)
  }
})

function draw() {
  if (memory) {
    const image = readFramebuffer(memory, state, previousFrame, pointerBits)
    if (image) {
      const { frame, width, height, data } = image
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height }
      context.putImageData(new ImageData(data, width, height), 0, 0)
      previousFrame = frame
      window.__iosFrames = frame
      displayWaking = false
      updateDisplayStatus()
    }
  }
  requestAnimationFrame(draw)
}
requestAnimationFrame(draw)

// Local test diagnostics use the existing shared-memory bridge, without a socket.
window.__iosJitCacheStats = () => {
  const base = window.__iosJitCacheState
  if (!base || !memory) return null
  const table = new BigUint64Array(memory.buffer, base, 64 * 4)
  const words = new Uint32Array(memory.buffer)
  const workers = []
  for (let core = 0; core < 64; core++) {
    const address = Number(Atomics.load(table, core * 4))
    if (!address) continue
    const read = at => Atomics.load(words, Number(table[core * 4 + at]) / 4)
    workers.push({core, active:Atomics.load(words,address/4), created:read(1), retired:read(2), budget:read(3)})
  }
  const global = window.__iosJitGlobalLimitState
  return {workers, active:workers.reduce((sum,worker)=>sum+worker.active,0), globalLimit:global ? Atomics.load(words,global/4) : 0}
}
window.__iosRegisters = () => {
  if (!memory) throw new Error('Guest memory is not ready.')
  const pointers = new Uint32Array(memory.buffer, state + 154 * 4, 6)
  const high = pointerBits === 64 ? new Uint32Array(memory.buffer, state + 166 * 4 + 4096 + 4, 6) : []
  return Array.from(pointers, (low, cpu) => {
    const pointer = low + (high[cpu] || 0) * 2 ** 32
    if (!pointer) return {cpu}
    const regs = new BigUint64Array(memory.buffer, pointer + 64, 33)
    return {cpu, env:pointer, fp:regs[29].toString(16), lr:regs[30].toString(16), sp:regs[31].toString(16), pc:regs[32].toString(16)}
  })
}
window.__iosDebug = async (command, cpu = 0, address = '0', length = 0) => {
  if (!memory) throw new Error('Guest memory is not ready.')
  if (!Number.isInteger(length) || length < 0 || length > 4096) throw new Error('Invalid debug read length.')
  const words = new Uint32Array(memory.buffer, state + 160 * 4, 6)
  if (Atomics.load(words, 0)) throw new Error('Another debug request is pending.')
  const value = BigInt(address)
  words[1] = cpu
  words[2] = Number(value & 0xffffffffn)
  words[3] = Number(value >> 32n)
  words[4] = length
  Atomics.store(words, 0, command)
  const deadline = Date.now() + 10000
  while (Atomics.load(words, 0)) {
    if (Date.now() >= deadline) throw new Error('Debug request timed out.')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  if ((words[5] | 0) !== 0) throw new Error(`Guest debug read failed: ${words[5] | 0}`)
  return Array.from(new Uint8Array(memory.buffer, state + 166 * 4, length))
}

// Configure only while the guest is paused. These fields belong to the host
// diagnostics buffer; no guest memory is modified. Zero generation disables it.
window.__iosTbTrace = (begin = null, end = null) => {
  if (!traceState) throw new Error('This runtime has no translation trace buffer.')
  const header = new Uint32Array(memory.buffer, traceState, 4)
  const view = new DataView(memory.buffer)
  if (begin === null) { Atomics.store(header, 0, 0); return }
  const lo = BigInt(begin), hi = BigInt(end)
  if (lo <= 0n || hi <= lo || hi > 0xffffffffffffffffn) throw new Error('Invalid trace range.')
  Atomics.store(header, 0, 0)
  Atomics.store(header, 1, 0)
  view.setBigUint64(traceState + 16, lo, true)
  view.setBigUint64(traceState + 24, hi, true)
  traceGeneration = (traceGeneration + 1) >>> 0 || 1
  Atomics.store(header, 0, traceGeneration)
}
window.__iosTbTraceRead = () => {
  if (!traceState) throw new Error('This runtime has no translation trace buffer.')
  const header = new Uint32Array(memory.buffer, traceState, 4)
  const view = new DataView(memory.buffer)
  const count = Math.min(Atomics.load(header, 1), header[2])
  return Array.from({length: count}, (_, i) => {
    const at = traceState + 32 + i * header[3]
    const hex = offset => '0x' + view.getBigUint64(at + offset, true).toString(16)
    return {pc: hex(0), env: hex(8), regs: Array.from({length: 32}, (_, r) => hex(16 + r * 8))}
  })
}
