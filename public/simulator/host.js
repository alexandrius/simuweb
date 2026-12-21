import { readFramebuffer } from '../ios/framebuffer.js'
import { connectPointerInput } from '../ios/pointer-input.js'

const screen = document.querySelector('#screen')
const context = screen.getContext('2d')
const form = document.querySelector('#boot-form')
const status = document.querySelector('#status')
const log = document.querySelector('#log')
const boot = document.querySelector('#boot')
const stop = document.querySelector('#stop')
const snapshot = document.querySelector('#snapshot')
const snapshotName = document.querySelector('#snapshot-name')
const snapshotSettings = document.querySelector('#snapshot-settings')
let worker, display, previous = -1

function finish(message) {
  worker?.terminate()
  worker = display = undefined
  boot.disabled = false
  stop.disabled = true
  status.textContent = message
}

snapshot.addEventListener('change', () => { snapshotSettings.hidden = !snapshot.checked })
form.addEventListener('submit', event => {
  event.preventDefault()
  if (worker) return
  if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    status.textContent = 'Cross-origin isolation is required for the Linux host.'
    return
  }
  const disk = document.querySelector('#disk').files[0]
  if (!disk) return
  const settings = {
    disk, ram: Number(document.querySelector('#ram').value), cpus: Number(document.querySelector('#cpus').value),
    snapshot: snapshot.checked ? snapshotName.value.trim() || 'simuweb-ready' : null,
    ethernet: document.querySelector('#ethernet').checked,
    paced: document.querySelector('#paced').checked,
  }
  log.textContent = ''
  boot.disabled = true
  stop.disabled = false
  const ethernetAfterDisk = settings.ethernet &&
    ['simuweb-launch', 'simuweb-multicore'].includes(settings.snapshot)
  startWorker(ethernetAfterDisk)

  function startWorker(ethernetAfterDisk, retryNetworkOrder = true) {
    worker?.terminate()
    display = undefined
    previous = -1
    context.clearRect(0, 0, screen.width, screen.height)
    status.textContent = 'Starting the guest worker…'
    const active = new Worker(new URL('./host-worker.js', import.meta.url), { type: 'module' })
    worker = active
    active.onerror = event => { if (worker === active) finish(event.message || 'Guest worker failed.') }
    active.onmessage = ({ data }) => {
      if (worker !== active) return
      if (data.type === 'retry-network-order' && retryNetworkOrder) {
        log.textContent += 'Retrying the snapshot with the alternate network device order.\n'
        startWorker(!ethernetAfterDisk, false)
        return
      }
      if (data.type === 'screen') display = data
      if (data.type === 'status') status.textContent = data.text
      if (data.type === 'exit') finish(`Guest exited with status ${data.text}.`)
      if (data.type === 'error') finish(data.text)
      if (data.type === 'serial' || data.type === 'diagnostic') {
        const line = data.text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '')
        log.textContent = (log.textContent + line + '\n').slice(-90000)
        log.scrollTop = log.scrollHeight
        if (line === 'SIMUWEB_SNAPSHOT_RESUMED') status.textContent = 'Snapshot resumed.'
        if (line.includes('Kernel panic')) status.textContent = 'The Linux kernel panicked.'
        if (line.includes('Reached target multi-user.target')) status.textContent = 'Linux is running.'
        if (line.includes('SIMUWEB_IOS_APP_LAUNCHED')) status.textContent = 'The iOS Simulator app launched.'
        if (line.includes('SIMUWEB_IOS_APP_READY')) status.textContent = 'The iOS Simulator app is running.'
      }
    }
    active.postMessage({ ...settings, ethernetAfterDisk })
  }
})
stop.addEventListener('click', () => finish('Stopped'))

connectPointerInput(screen, ({ phase, x, y, delay }) => {
  if (!display?.touch) return true
  const words = new Uint32Array(display.memory.buffer, display.touch, 6 + 256 * 4)
  if (words[0] !== 1 || words[1] !== 256) return true
  const write = Atomics.load(words, 2)
  if (((write - Atomics.load(words, 3)) >>> 0) >= words[1]) return false
  words.set([phase, x, y, delay], 6 + write % words[1] * 4)
  Atomics.store(words, 2, (write + 1) >>> 0)
  return true
}, () => display && previous !== -1)

function draw() {
  if (display) {
    const image = readFramebuffer(display.memory, display.state, previous, 64)
    if (image) {
      const { frame, width, height, data } = image
      if (screen.width !== width || screen.height !== height) { screen.width = width; screen.height = height }
      context.putImageData(new ImageData(data, width, height), 0, 0)
      previous = frame
    }
  }
  requestAnimationFrame(draw)
}
requestAnimationFrame(draw)
