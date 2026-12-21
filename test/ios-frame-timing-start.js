(() => {
  window.__iosFrameTiming?.stop()
  const canvas = document.querySelector('#display')
  if (window.__iosDisplayAwake === false) throw Error('Wake the guest before measuring input latency')
  const started = performance.now()
  const region = window.__iosFrameTimingRegion || null
  const result = {startedUtc:new Date().toISOString(), region, events:[], frames:[], dropped:0}
  let active = true, last = -1, lastHash = null
  const changed = () => {
    if (!region) return true
    const pixels = canvas.getContext('2d').getImageData(...region).data
    let hash = 2166136261
    for (let i=0;i<pixels.length;i+=32) {
      hash=Math.imul(hash^pixels[i],16777619)
      hash=Math.imul(hash^pixels[i+1],16777619)
      hash=Math.imul(hash^pixels[i+2],16777619)
    }
    const different=hash!==lastHash
    lastHash=hash
    return different
  }
  const record = event => result.events.push({
    type:event.type, elapsedMs:performance.now()-started,
    x:event.clientX, y:event.clientY,
  })
  const events = ['pointerdown','pointerup','pointercancel']
  events.forEach(type => canvas.addEventListener(type,record))
  const frame = () => {
    if (!active) return
    const current = window.__iosFrames || 0
    if (current !== last) {
      last = current
      if ((!result.frames.length || result.events.length) && changed()) {
        if (result.frames.length < 64) result.frames.push({
          frame:current, elapsedMs:performance.now()-started,
          awake:window.__iosDisplayAwake,
          png:canvas.toDataURL('image/png'),
        })
        else result.dropped++
      }
    }
    requestAnimationFrame(frame)
  }
  window.__iosFrameTiming = {result, stop() {
    active = false
    events.forEach(type => canvas.removeEventListener(type,record))
    return {...result,stoppedUtc:new Date().toISOString()}
  }}
  frame()
  return {startedUtc:result.startedUtc,frame:window.__iosFrames,awake:window.__iosDisplayAwake}
})()
