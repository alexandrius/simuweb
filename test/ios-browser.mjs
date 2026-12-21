// Explicit experimental test; leaves the default Stage 1 smoke test unchanged.
import { chromium } from 'playwright'
import { resolve } from 'node:path'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { profileBrowserWorkers } from './profile-browser-workers.mjs'

const root = resolve('port/firmware/iPhone12,1_26.6.2_extract')
const files = [
  'kernelcache.release.iphone12b', 'DeviceTree.no-lcd-notify.dtb',
  '094-95954-090.dmg.aea.trustcache.prefs', '094-95954-090.dmg.aea.root_hash',
  ...['nvram', 'nvme.2', 'nvme.3', 'nvme.4', 'nvme.6', 'nvme.7'].map((name) => `nvme/${name}`),
].map((name) => resolve(root, name))
const browser = await chromium.launch({ headless: process.env.IOS_HEADFUL !== '1' })
const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } })
const errors = []
const tracePrefix = process.env.IOS_TRACE_PREFIX || '/tmp/simuweb-ios-browser'
const screenshotPath = process.env.IOS_SCREENSHOT || 'test/ios-browser.png'
const framebufferPath = process.env.IOS_FRAMEBUFFER || 'artifacts/ios26-browser/framebuffer.png'
let deadline = 0
let guestPaused = false
let stopRequested = false
let controlTimer
let previousSerial = ''
writeFileSync(`${tracePrefix}-full-serial.log`, '')
function archiveSerial(text) {
  if (text === previousSerial) return ''
  let addition = text
  if (previousSerial && text.startsWith(previousSerial)) {
    addition = text.slice(previousSerial.length)
  } else if (previousSerial) {
    const anchor = previousSerial.slice(-2048)
    const overlap = text.lastIndexOf(anchor)
    addition = overlap >= 0 ? text.slice(overlap + anchor.length)
      : '\n[ARCHIVE GAP: no overlapping snapshot]\n' + text
  }
  appendFileSync(`${tracePrefix}-full-serial.log`, addition)
  previousSerial = text
  return addition
}
async function capture(framePng) {
  await page.screenshot({ path: screenshotPath, fullPage: true })
  const png = framePng || await page.locator('#display').evaluate(canvas => canvas.toDataURL('image/png'))
  mkdirSync('artifacts/ios26-browser', {recursive:true})
  writeFileSync(framebufferPath, Buffer.from(png.split(',')[1], 'base64'))
}
const control = async (chunk) => {
  for (const line of String(chunk).trim().split(/\r?\n/)) {
    const [command, ...args] = line.trim().split(/\s+/)
    if (command === 'wake') { await page.locator('[data-button="1"]').click(); console.log('Sent manual side-button wake') }
    if (command === 'swipe' || command === 'tap') {
      if (!await page.evaluate(() => Boolean(window.__iosTouchState))) throw new Error('This runtime has no touchscreen bridge')
      const values = args.map(Number)
      if (values.length < (command === 'tap' ? 2 : 4)) throw new Error('Touch coordinates are required')
      const [x0, y0, x1 = x0, y1 = y0, duration = 600, steps = 24] = values
      if (values.some(v => !Number.isFinite(v)) || x0 < 0 || x0 > 828 || y0 < 0 || y0 > 1792 || x1 < 0 || x1 > 828 || y1 < 0 || y1 > 1792 || duration < 0 || duration > 10000 || !Number.isInteger(steps) || steps < 1 || steps > 120) throw new Error('Invalid touch coordinates or timing')
      const box = await page.locator('#display').boundingBox()
      const position = (x, y) => [box.x + 1 + x / 828 * (box.width - 2), box.y + 1 + y / 1792 * (box.height - 2)]
      await page.mouse.move(...position(x0, y0))
      await page.mouse.down()
      try {
        if (command === 'swipe') {
          for (let i = 1; i <= steps; i++) {
            await page.waitForTimeout(duration / steps)
            await page.mouse.move(...position(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps))
          }
        } else await page.waitForTimeout(100)
      } finally { await page.mouse.up() }
      console.log(`Sent browser ${command} ${args.join(' ')}`)
    }
    if (command === 'capture') { await capture(); console.log('Captured current browser framebuffer') }
    if (command === 'profile') {
      const seconds=Number(args[0]||10),outputDirectory=args[1]||`${tracePrefix}-cpu-profile`
      const profiles=await profileBrowserWorkers(browser,{durationMs:seconds*1000,outputDirectory})
      console.log(`Saved ${profiles.length} browser worker CPU profiles to ${outputDirectory}`)
    }
    if (command === 'stop') { await capture(); stopRequested = true; console.log('Requested controlled harness shutdown') }
    if (command === 'extend') { deadline += 3600000; console.log(`Extended harness deadline to ${new Date(deadline).toISOString()}`) }
    if (command === 'regs') console.log('registers', JSON.stringify(await page.evaluate(() => window.__iosRegisters())))
    if (command === 'inspect') {
      const [sourcePath, outputPath] = args
      if (!sourcePath || !outputPath) throw new Error('inspect requires source and output paths')
      const result = await page.evaluate(source => (0, eval)(source), readFileSync(sourcePath, 'utf8'))
      writeFileSync(outputPath, JSON.stringify(result, null, 2) + '\n')
      console.log(`Saved browser diagnostics to ${outputPath}`)
    }
    if (command === 'trace-start') {
      const wasPaused = guestPaused
      try {
        if (!wasPaused) { await page.evaluate(() => window.__iosDebug(2)); guestPaused = true }
        await page.evaluate(([begin, end]) => window.__iosTbTrace(begin, end), args)
        console.log(`Enabled bounded guest trace ${args.join('..')}`)
      } finally {
        if (!wasPaused && guestPaused) { await page.evaluate(() => window.__iosDebug(3)); guestPaused = false }
      }
    }
    if (command === 'trace-stop') { await page.evaluate(() => window.__iosTbTrace()); console.log('Disabled guest trace') }
    if (command === 'trace-dump') {
      const outputPath = args[0] || `${tracePrefix}-tb-trace.json`
      const records = await page.evaluate(() => window.__iosTbTraceRead())
      writeFileSync(outputPath, JSON.stringify(records, null, 2) + '\n')
      console.log(`Saved ${records.length} guest trace entries to ${outputPath}`)
    }
    if (command === 'pause' || command === 'resume') {
      await page.evaluate(command => window.__iosDebug(command === 'pause' ? 2 : 3), command)
      guestPaused = command === 'pause'
      console.log(`Guest ${command}`)
    }
    if (command === 'read' || command === 'phys') {
      const [cpu, address, length] = command === 'phys' ? ['0', ...args] : args
      const bytes = await page.evaluate(({command,cpu,address,length}) => window.__iosDebug(command,cpu,address,length),{command:command === 'phys' ? 4 : 1,cpu:Number(cpu),address,length:Number(length)})
      console.log(`memory ${command === 'phys' ? 'physical' : cpu} ${address}`,Buffer.from(bytes).toString('hex'))
    }
  }
}
if (process.env.IOS_CONTROL === '1' || process.env.IOS_CONTROL_FILE) {
  let controlQueue = Promise.resolve()
  const enqueue = chunk => {
    controlQueue = controlQueue.then(() => control(chunk)).catch(error => console.log('Control:', error.message))
  }
  if (process.env.IOS_CONTROL === '1') process.stdin.on('data', enqueue)
  if (process.env.IOS_CONTROL_FILE) {
    const path = process.env.IOS_CONTROL_FILE
    appendFileSync(path, '')
    let offset = 0
    controlTimer = setInterval(() => {
      try {
        const input = readFileSync(path, 'utf8')
        if (input.length < offset) offset = 0
        const end = input.lastIndexOf('\n') + 1
        if (end > offset) { enqueue(input.slice(offset, end)); offset = end }
      } catch (error) { console.log('Control file:', error.message) }
    }, 500)
  }
}
page.on('pageerror', (error) => { errors.push(error.message); console.log('pageerror', error.stack || error.message) })
page.on('console', (message) => {
  const text = message.text()
  if (text.startsWith('WASM_JIT_PROFILE ') || text.startsWith('WASM_JIT_OVERLAP ')) console.log(text)
  if (message.type() === 'error') console.log('console error', text)
})
page.on('crash', () => { errors.push('Browser renderer crashed'); console.log('renderer crashed') })
try {
  await page.goto(process.env.IOS_BASE_URL || 'http://127.0.0.1:5174/ios/index.html?memory64=fast&touch=7&icount=2&jitThreshold=64', { waitUntil: 'domcontentloaded' })
  await page.locator('#firmware').setInputFiles(files)
  await page.locator('#nand').setInputFiles(resolve(process.env.IOS_NAND || 'port/firmware/nvme-browser-source.img'))
  const bootStarted = Date.now()
  const milestones = {startedUtc:new Date(bootStarted).toISOString(),events:[]}
  const milestone = name => {
    if(milestones.events.some(event=>event.name===name))return
    milestones.events.push({name,elapsedMs:Date.now()-bootStarted})
    writeFileSync(`${tracePrefix}-milestones.json`,JSON.stringify(milestones,null,2)+'\n')
  }
  milestone('boot-click')
  await page.locator('#boot').click()
  deadline = Date.now() + Number(process.env.IOS_TIMEOUT || 10800000)
  let last = '', wakeAt = 0, wakeSent = false, bootComplete = false, checkpoint = false, cpuReportAt = 0, wakeAttempts = 0, panicHeld = false
  let requestedPower = null, offAfterWake = false
  let timeoutReported = false
  while (!stopRequested && (Date.now() < deadline || process.env.IOS_HOLD_ON_TIMEOUT === '1')) {
    await page.waitForTimeout(1000)
    if (!timeoutReported && Date.now() >= deadline) {
      timeoutReported = true
      await capture()
      console.log('Harness deadline reached; preserving the guest for inspection (IOS_HOLD_ON_TIMEOUT=1)')
    }
    const state = await page.evaluate(() => ({
      status: document.querySelector('#status').textContent,
      text: document.querySelector('#log').textContent,
      frames: window.__iosFrames || 0,
      memory: window.__iosMemory?.buffer.byteLength || 0,
      jit: (document.querySelector('#log').textContent.match(/WASM-JIT compiled=\d+ active=\d+ evicted=\d+/g) || []).at(-1) || null,
      cpus: window.__iosMemory ? Array.from({length:6}, (_, i) => {
        const data = new Uint32Array(window.__iosMemory.buffer, window.__iosState + 136 * 4, 18)
        return {blocks:data[i], pc: ((BigInt(data[7 + i * 2]) << 32n) | BigInt(data[6 + i * 2])).toString(16)}
      }) : [],
    }))
    state.elapsedMs = Date.now()-bootStarted
    for(const [name,pattern] of [
      ['root',/BSD root:/],['early-boot',/Early boot complete/],
      ['backboardd',/Successfully spawned backboardd/],
      ['preboard',/Successfully spawned PreBoard/],['panic',/^panic\(cpu/m],
    ])if(pattern.test(state.text))milestone(name)
    writeFileSync(`${tracePrefix}-serial.log`, state.text)
    const addition = archiveSerial(state.text)
    for (const match of addition.matchAll(/request_power_change[^\r\n]*\bpowerstate ([01])\b/g)) {
      requestedPower = Number(match[1])
      if (wakeSent && requestedPower === 0) offAfterWake = true
    }
    writeFileSync(`${tracePrefix}-state.json`, JSON.stringify(state))
    if (Date.now() >= cpuReportAt) { console.log(`vm ${guestPaused ? 'paused' : 'running'}${panicHeld ? ' (panic recorded)' : ''}`, 'cpus', JSON.stringify(state.cpus), state.jit || ''); cpuReportAt = Date.now() + 10000 }
    const summary = `${state.status} | ${state.memory} bytes | frames ${state.frames} | ${state.text.slice(-250).replaceAll('\n', ' ')}`
    if (summary !== last) { console.log(summary); last = summary }
    if (errors.length) throw new Error(errors.join('\n'))
    if (/Error:|Aborted\(|RuntimeError|unreachable|out of bounds|QEMU exited/.test(state.status)) throw new Error(state.status)
    const panic = state.text.match(/^panic\(cpu[^\n]*/m)
    if (panic) {
      if (process.env.IOS_HOLD_ON_PANIC !== '1') throw new Error(panic[0])
      if (!panicHeld) {
        await page.evaluate(() => window.__iosDebug(2))
        guestPaused = true
        panicHeld = true
        await capture()
        console.log(`Paused panicked guest for inspection: ${panic[0]}`)
      }
    }
    if (panicHeld) continue
    bootComplete ||= /Early boot complete/.test(state.text)
    if (!wakeSent && !wakeAt && /Successfully spawned PreBoard/.test(state.text)) wakeAt = Date.now() + 15000
    if (!checkpoint && wakeAt && Date.now() >= wakeAt) {
      // Allow an initial off/on recovery cycle, then hold an already-awake
      // display while slow software rendering finishes. Repeated host-time
      // button presses otherwise turn it off before its first image arrives.
      if (!(wakeSent && offAfterWake && requestedPower === 1)) {
        await page.locator('[data-button="1"]').click()
        wakeSent = true
        wakeAttempts++
        console.log(`Sent side-button wake (${wakeAttempts}, requested power ${requestedPower})`)
      }
      wakeAt = wakeAttempts < 30 ? Date.now() + 120000 : 0
    }
    const imageReady = !checkpoint && state.frames > 2 && bootComplete && wakeSent && await page.evaluate(() => {
      const canvas = document.querySelector('#display')
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let dark = 0, light = 0
      for (let i = 0; i < pixels.length; i += 16) {
        const brightness = pixels[i] + pixels[i + 1] + pixels[i + 2]
        dark += brightness < 300
        light += brightness > 690
      }
      // Reject the all-black boot surface and the initial all-white userspace frame.
      return dark > 100 && light > 1000 ? canvas.toDataURL('image/png') : null
    })
    if (imageReady && !checkpoint) {
      checkpoint = true
      milestone('display-checkpoint')
      // Preserve the same frame that passed the pixel check before another
      // queued button event or display update can replace it.
      writeFileSync(`${tracePrefix}-checkpoint.png`, Buffer.from(imageReady.split(',')[1], 'base64'))
      await capture(imageReady)
      console.log(`Rendered browser checkpoint; inspect ${screenshotPath}; first frame ${tracePrefix}-checkpoint.png`)
      if (process.env.IOS_HOLD_ON_CHECKPOINT !== '1') break
    }
  }
  await page.screenshot({ path: screenshotPath, fullPage: true })
  if (!checkpoint && !stopRequested) throw new Error('Browser did not reach the userspace/display checkpoint before the timeout.')
} catch (error) {
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {})
  throw error
} finally {
  clearInterval(controlTimer)
  await browser.close()
  process.stdin.pause()
}
