const run = document.querySelector('#run')
const stop = document.querySelector('#stop')
const status = document.querySelector('#status')
const metadata = document.querySelector('#metadata')
const output = document.querySelector('#output')
let worker, timer

function finish(text) {
  clearTimeout(timer)
  worker?.terminate()
  worker = undefined
  status.textContent = text
  run.disabled = false
  stop.disabled = true
}

run.addEventListener('click', () => {
  if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    status.textContent = 'WebAssembly threads require cross-origin isolation. Open the local SimuWeb server.'
    return
  }
  output.textContent = ''
  output.hidden = true
  metadata.hidden = true
  run.disabled = true
  stop.disabled = false
  status.textContent = 'Starting…'

  try {
    const active = new Worker(new URL('./machine.js', import.meta.url), { type: 'module' })
    worker = active
    timer = setTimeout(() => finish('The sample timed out.'), 60000)
    active.onerror = event => { if (worker === active) finish(event.message || 'Simulator worker failed.') }
    active.onmessage = ({ data }) => {
      if (worker !== active) return
      if (data.type === 'status') status.textContent = data.text
      if (data.type === 'metadata') {
        metadata.textContent = `ARM64 · iOS Simulator ${data.minimum} · entry ${data.entry}`
        metadata.hidden = false
      }
      if (data.type === 'output' || data.type === 'diagnostic') {
        output.textContent = (output.textContent + data.text + '\n').slice(-16000)
        output.hidden = false
      }
      if (data.type === 'exit') finish(`Exited with status ${data.code}`)
      if (data.type === 'error') finish(data.text)
    }
  } catch (error) {
    finish(error.message)
  }
})

stop.addEventListener('click', () => finish('Stopped'))
