import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { routeSimulatorTestRuntime } from './simulator-test-runtime.mjs'

const [disk, runtime] = process.argv.slice(2)
assert(disk, 'Usage: node test/simulator-rep-movsb.mjs <probe.img> [unpublished QEMU binary]')

const server = await createServer({ logLevel: 'warn', server: { host: '127.0.0.1', port: 0 } })
let browser
try {
  await server.listen()
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch()
  const context = await browser.newContext()
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    return routeSimulatorTestRuntime(route, url.pathname, runtime) ?? route.continue()
  })
  const page = await context.newPage()
  await page.addInitScript(() => {
    window.repMarkers = {}
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options)
        if (new URL(url).pathname !== '/simulator/host-worker.js') return
        this.addEventListener('message', ({ data }) => {
          const marker = data.type === 'serial' && /^SIMUWEB_REP_(\w+)$/.exec(data.text)
          if (marker) window.repMarkers[marker[1]] = performance.now()
        })
      }
    }
  })
  await page.goto(`${origin}/simulator/host.html`)
  await page.locator('#disk').setInputFiles(disk)
  await page.locator('#ram').selectOption('1024')
  await page.locator('#boot').click()
  try {
    await page.waitForFunction(() => {
      const { PASS, FAIL } = window.repMarkers
      return PASS !== undefined || FAIL !== undefined || !document.querySelector('#boot').disabled
    }, null, { timeout: 120_000 })
    const { COPY_START, COPY_END, FILL_START, FILL_END, PASS, FAIL } = await page.evaluate(() => window.repMarkers)
    assert(FAIL === undefined && PASS !== undefined, 'Guest string-instruction correctness checks failed')
    assert([COPY_START, COPY_END, FILL_START, FILL_END].every(Number.isFinite))
    console.log(JSON.stringify({ runtime: runtime || 'published', bytes: 1048576,
      copyMs: COPY_END - COPY_START, fillMs: FILL_END - FILL_START }))
  } catch (error) {
    console.error(await page.locator('#status').textContent(), await page.locator('#log').textContent())
    throw error
  }
} finally {
  await browser?.close()
  await server.close()
}
