import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { routeSimulatorTestRuntime } from './simulator-test-runtime.mjs'

const [disk, snapshot, marker = '0.451,0.261,0.00835'] = process.argv.slice(2)
const [left, top, step] = marker.split(',').map(Number)
const warmup = Number(process.env.SIMUWEB_FPS_WARMUP_MS ?? 60_000)
const runtime = process.env.SIMUWEB_X86_TEST_RUNTIME
const jitThreshold = process.env.SIMUWEB_WASM_JIT_THRESHOLD
const lazyRam = process.env.SIMUWEB_WASM_LAZY_RAM === '1'
const ram = process.env.SIMUWEB_FPS_RAM ?? '8192'
assert(disk && snapshot,
  'Usage: node test/simulator-frame-rate.mjs <qcow2> <snapshot> [left,top,step]')
assert(left > 0 && top > 0 && top < 1 && step > 0 && left + 7 * step < 1)
assert(Number.isSafeInteger(warmup) && warmup >= 0)
assert(jitThreshold === undefined || /^[1-9]\d{0,4}$/.test(jitThreshold))

const server = await createServer({ logLevel: 'warn', server: { host: '127.0.0.1', port: 0 } })
let browser
let page
try {
  await server.listen()
  const { port } = server.httpServer.address()
  const origin = `http://127.0.0.1:${port}`
  browser = await chromium.launch()
  const context = await browser.newContext()
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname !== '/simulator/host-worker.js') {
      return routeSimulatorTestRuntime(route, url.pathname, runtime) ?? route.continue()
    }
    const response = await route.fetch()
    let source = await response.text()
    const profile = "if (snapshot === 'simuweb-multicore')"
    assert(source.includes(profile), 'Could not select the four-core JIT profile')
    source = source.replace(profile, 'if (cpus === 4)')
    if (jitThreshold !== undefined || lazyRam) {
      const start = "instance.ENV.SIMUWEB_DISPLAY = '1'"
      assert(source.includes(start), 'Could not set the trial runtime options')
      const options = []
      if (jitThreshold !== undefined) options.push(`instance.ENV.SIMUWEB_WASM_JIT_THRESHOLD = '${jitThreshold}'`)
      if (lazyRam) options.push("instance.ENV.SIMUWEB_WASM_LAZY_RAM = '1'")
      source = source.replace(start, [start, ...options].join('\n        '))
    }
    return route.fulfill({ response, body: source })
  })
  page = await context.newPage()
  await page.addInitScript(({ snapshot, left, top, step }) => {
    const NativeWorker = window.Worker
    let display
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options)
        if (new URL(url, location.href).pathname === '/simulator/host-worker.js') {
          this.addEventListener('message', ({ data }) => {
            if (data.type === 'screen') display = data
          })
        }
      }

      postMessage(settings, ...args) {
        if (settings?.snapshot === snapshot) {
          settings = { ...settings, ethernetAfterDisk: true }
        }
        super.postMessage(settings, ...args)
      }
    }

    let markerValue
    let frameCount = 0
    const putImageData = CanvasRenderingContext2D.prototype.putImageData
    CanvasRenderingContext2D.prototype.putImageData = function (image, ...args) {
      const result = putImageData.call(this, image, ...args)
      if (this.canvas.id !== 'screen') return result
      const appBackground = (Math.floor((top + 0.05) * image.height) * image.width +
        Math.floor(left * image.width)) * 4
      const red = image.data[appBackground], green = image.data[appBackground + 1], blue = image.data[appBackground + 2]
      if (red >= 48 || green <= 44 || green >= 94 || blue <= 119 || blue >= 182) return result
      const row = Math.floor(top * image.height) * image.width
      let value = 0
      for (let index = 0; index < 8; index++) {
        const pixel = (row + Math.floor((left + index * step) * image.width)) * 4
        const r = image.data[pixel], g = image.data[pixel + 1], b = image.data[pixel + 2]
        if (Math.max(r, g, b) - Math.min(r, g, b) > 12 || (r >= 40 && r <= 200)) return result
        if (r > 200) value |= 1 << index
      }
      if (value !== markerValue) frameCount++
      markerValue = value
      return result
    }

    window.frameRateProbe = () => {
      const cpu = display && new Uint32Array(display.memory.buffer, display.state + 136 * 4, 4)
      const blocks = cpu && Array.from(cpu, (_, index) => Atomics.load(cpu, index))
      return { frameCount, now: performance.now(), blocks }
    }
  }, { snapshot, left, top, step })

  await page.goto(`${origin}/simulator/host.html`)
  await page.locator('#disk').setInputFiles(disk)
  await page.locator('#ram').selectOption(ram)
  await page.locator('#cpus').selectOption('4')
  await page.locator('#snapshot').check()
  await page.locator('#snapshot-name').fill(snapshot)
  await page.locator('#ethernet').check()
  const bootStarted = performance.now()
  await page.locator('#boot').click()
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('SIMUWEB_SNAPSHOT_RESUMED') ||
    !document.querySelector('#boot').disabled, null, { timeout: 8 * 60 * 1000 })
  assert.match(await page.locator('#log').textContent(), /SIMUWEB_SNAPSHOT_RESUMED/,
    await page.locator('#status').textContent())
  const resumeMs = Math.round(performance.now() - bootStarted)
  console.error('Snapshot resumed. Measuring with the browser offline.')
  await context.setOffline(true)
  await page.waitForFunction(() => window.frameRateProbe().frameCount > 0, null, { timeout: 60_000 })
  console.error('UIKit animation detected. Waiting for the warm-up and sample.')
  const result = await page.evaluate(async warmup => {
    if (warmup) await new Promise(resolve => setTimeout(resolve, warmup))
    const readRing = () => {
      const log = document.querySelector('#log').textContent
      const stats = [...log.matchAll(/SIMUWEB_RING_FRAMES (\d+)(?: submits (\d+) copies (\d+) wait_ns (\d+) copy_ns (\d+))?/g)].at(-1)
      return stats?.slice(1).map(value => value === undefined ? null : Number(value))
    }
    const ringStart = readRing()
    const start = window.frameRateProbe()
    await new Promise(resolve => setTimeout(resolve, 30_000))
    const end = window.frameRateProbe()
    const seconds = (end.now - start.now) / 1000
    const frames = end.frameCount - start.frameCount
    const blocksPerSecond = end.blocks?.map((total, index) =>
      Math.round(((total - start.blocks[index]) >>> 0) / seconds))
    const ringEnd = readRing()
    const [ringFrames, submittedFrames, copiedFrames, waitNs, copyNs] = ringEnd?.map((total, index) => {
      const start = ringStart?.[index]
      return start == null || total == null ? null : total - start
    }) ?? []
    return { seconds, frames, displayedFps: frames / seconds, blocksPerSecond, ringFrames, submittedFrames, copiedFrames,
      copyMsPerFrame: copiedFrames > 0 ? copyNs / copiedFrames / 1e6 : null,
      waitMsPerFrame: copiedFrames > 0 ? waitNs / copiedFrames / 1e6 : null }
  }, warmup)
  console.log(JSON.stringify({ snapshot, ramMiB: Number(ram), jitThreshold: jitThreshold && Number(jitThreshold), lazyRam, resumeMs, ...result }))
  const minimum = Number(process.env.SIMUWEB_MIN_FPS || 0)
  if (minimum > 0) assert(result.displayedFps >= minimum, `Rendered fewer than ${minimum} frames per second`)
} finally {
  try {
    if (page && process.env.SIMUWEB_FPS_LOG && !page.isClosed()) {
      const log = await page.locator('#log').textContent({ timeout: 2000 }).catch(() => null)
      if (log !== null) await writeFile(process.env.SIMUWEB_FPS_LOG, log)
    }
  } finally {
    await browser?.close()
    await server.close()
  }
}
