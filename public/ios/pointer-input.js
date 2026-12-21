// One finger or primary mouse drag, in the guest's normalized display space.
export function connectPointerInput(canvas, publish, isReady = () => true) {
  let active = null, lastTime = null, pending = [], scheduled = false

  function flush() {
    while (pending.length) {
      const event = pending[0]
      const delay = event.phase === 1 || lastTime === null ? 0
        : Math.max(1, Math.min(100, Math.round(event.time - lastTime)))
      if (!publish({ ...event, delay })) break
      pending.shift()
      lastTime = event.time
    }
    if (pending.length && !scheduled) {
      scheduled = true
      requestAnimationFrame(() => { scheduled = false; flush() })
    }
  }

  function send(event, phase) {
    const rect = canvas.getBoundingClientRect()
    const scale = (value, start, length) => Math.round(Math.max(0, Math.min(1,
      (value - start) / length)) * 32767)
    const sample = { phase, x: scale(event.clientX, rect.left + canvas.clientLeft, canvas.clientWidth),
      y: scale(event.clientY, rect.top + canvas.clientTop, canvas.clientHeight), time: event.timeStamp }
    // Under backpressure, keep the latest movement and always retain release.
    if (phase === 2 && pending.at(-1)?.phase === 2) pending[pending.length - 1] = sample
    else pending.push(sample)
    flush()
  }

  canvas.addEventListener('pointerdown', event => {
    if (active !== null || !event.isPrimary || event.button !== 0 || !isReady()) return
    active = event.pointerId
    canvas.setPointerCapture(active)
    event.preventDefault()
    send(event, 1)
  })
  canvas.addEventListener('pointermove', event => {
    if (event.pointerId !== active) return
    event.preventDefault()
    send(event, 2)
  })
  const release = event => {
    if (event.pointerId !== active) return
    active = null
    event.preventDefault()
    send(event, 3)
  }
  canvas.addEventListener('pointerup', release)
  canvas.addEventListener('pointercancel', release)
  canvas.addEventListener('lostpointercapture', release)
}
