#!/usr/bin/env node
// End-to-end browser test of the live simulator viewer.
// Requires Playwright (devDependency in this repo) and a ready simulator.
// Usage: node scripts/test-live-e2e.mjs [viewerUrl] [--wait-ready]
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

const viewerUrl = (process.argv.find((a) => a.startsWith('http')) || 'http://127.0.0.1:5190').replace(/\/+$/, '')
const waitReady = process.argv.includes('--wait-ready')
const artifacts = path.resolve('artifacts')
fs.mkdirSync(artifacts, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function log(...a) { console.log(new Date().toISOString(), ...a) }

async function canvasHash(page) {
  return page.evaluate(() => {
    const c = document.getElementById('screen')
    const d = c.toDataURL()
    let h = 5381
    for (let i = 0; i < d.length; i += 1) h = ((h * 33) ^ d.charCodeAt(i)) >>> 0
    return h + ':' + c.width + 'x' + c.height
  })
}

async function waitForCanvasChange(page, prevHash, timeoutMs = 8000) {
  await page.waitForFunction((prev) => {
    const c = document.getElementById('screen')
    const d = c.toDataURL()
    let h = 5381
    for (let i = 0; i < d.length; i += 1) h = ((h * 33) ^ d.charCodeAt(i)) >>> 0
    return (h + ':' + c.width + 'x' + c.height) !== prev
  }, prevHash, { timeout: timeoutMs, polling: 25 })
}

async function armClick(page) {
  await page.evaluate(() => {
    const c = document.getElementById('screen')
    const hash = () => {
      const d = c.toDataURL()
      let h = 5381
      for (let i = 0; i < d.length; i += 1) h = ((h * 33) ^ d.charCodeAt(i)) >>> 0
      return h + ':' + c.width + 'x' + c.height
    }
    window.__click = { armed: true, t0: 0, tChange: 0, base: hash() }
    if (window.__clickRaf) cancelAnimationFrame(window.__clickRaf)
    const tick = () => {
      if (!window.__click) return
      if (window.__click.t0 && !window.__click.tChange) {
        if (hash() !== window.__click.base) window.__click.tChange = performance.now()
      }
      if (!window.__click.tChange) window.__clickRaf = requestAnimationFrame(tick)
    }
    window.__clickRaf = requestAnimationFrame(tick)
  })
  await page.evaluate(() => {
    const c = document.getElementById('screen')
    if (window.__clickListener) c.removeEventListener('pointerup', window.__clickListener, true)
    window.__clickListener = () => {
      if (window.__click && window.__click.armed) {
        window.__click.armed = false
        window.__click.t0 = performance.now()
      }
    }
    c.addEventListener('pointerup', window.__clickListener, true)
  })
}

async function armClickImmediate(page) {
  await page.evaluate(() => {
    const c = document.getElementById('screen')
    const hash = () => {
      const d = c.toDataURL()
      let h = 5381
      for (let i = 0; i < d.length; i += 1) h = ((h * 33) ^ d.charCodeAt(i)) >>> 0
      return h + ':' + c.width + 'x' + c.height
    }
    window.__click = { armed: false, t0: performance.now(), tChange: 0, base: hash() }
    if (window.__clickRaf) cancelAnimationFrame(window.__clickRaf)
    const tick = () => {
      if (!window.__click) return
      if (window.__click.t0 && !window.__click.tChange) {
        if (hash() !== window.__click.base) window.__click.tChange = performance.now()
      }
      if (!window.__click.tChange) window.__clickRaf = requestAnimationFrame(tick)
    }
    window.__clickRaf = requestAnimationFrame(tick)
  })
}

async function readClickResult(page, timeoutMs = 10000) {
  await page.waitForFunction(() => window.__click && (window.__click.tChange > 0), null, { timeout: timeoutMs, polling: 30 })
  return page.evaluate(() => ({
    latencyMs: Math.round(window.__click.tChange - window.__click.t0),
    t0: window.__click.t0,
    tChange: window.__click.tChange,
  }))
}

async function clickCanvasNorm(page, nx, ny) {
  const box = await page.locator('#screen').boundingBox()
  if (!box) throw new Error('canvas not visible')
  const x = box.x + box.width * nx
  const y = box.y + box.height * ny
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(70)
  await page.mouse.up()
}

async function main() {
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1000, height: 1000 } })
  const errors = []
  page.on('pageerror', (e) => { errors.push(String(e)); log('PAGEERROR', e.message) })
  page.on('console', (m) => { if (m.type() === 'error') log('CONSOLE_ERR', m.text()) })
  await page.goto(viewerUrl + '/', { waitUntil: 'domcontentloaded' })
  const meta = () => page.locator('#meta').innerText()
  if (waitReady) {
    log('waiting for Settings ready…')
    await page.waitForFunction(() => {
      const m = document.getElementById('meta').innerText
      return m.includes('Settings · ready')
    }, null, { timeout: 9 * 60 * 1000, polling: 500 })
  }
  await page.waitForFunction(() => document.getElementById('meta').innerText.includes('Settings · ready'), null, { timeout: 60000, polling: 250 })
  await sleep(500)
  const result = { startedAt: new Date().toISOString(), steps: [] }
  log('META_READY', await meta())
  await page.screenshot({ path: path.join(artifacts, 'live-e2e-1-root.png') })
  const hRoot = await canvasHash(page)
  result.steps.push({ step: 'ready', meta: await meta(), hash: hRoot })

  // 1. Tap General row -> General page
  await armClick(page)
  await clickCanvasNorm(page, 0.35, 0.173)
  let r = await readClickResult(page, 8000)
  await sleep(250)
  const hGeneral = await canvasHash(page)
  await page.screenshot({ path: path.join(artifacts, 'live-e2e-2-general.png') })
  log('GENERAL latencyMs=' + r.latencyMs, 'changed=' + (hGeneral !== hRoot), 'meta=' + await meta())
  result.steps.push({ step: 'general', ...r, changed: hGeneral !== hRoot, meta: await meta() })
  if (hGeneral === hRoot) throw new Error('General tap did not change canvas')

  // 2. Tap About row on General page (first row, same y as General on root)
  await armClick(page)
  await clickCanvasNorm(page, 0.35, 0.173)
  r = await readClickResult(page, 8000)
  await sleep(250)
  const hAbout = await canvasHash(page)
  await page.screenshot({ path: path.join(artifacts, 'live-e2e-3-about.png') })
  log('ABOUT latencyMs=' + r.latencyMs, 'changed=' + (hAbout !== hGeneral), 'meta=' + await meta())
  result.steps.push({ step: 'about', ...r, changed: hAbout !== hGeneral, meta: await meta() })

  // 3. Back via viewer Back button (from About -> General, then General -> root)
  await armClickImmediate(page)
  await page.locator('#btn-back').click()
  r = await readClickResult(page, 10000)
  await sleep(250)
  const hBack1 = await canvasHash(page)
  log('BACK1 latencyMs=' + r.latencyMs, 'changed=' + (hBack1 !== hAbout), 'meta=' + await meta())
  result.steps.push({ step: 'back-about->general', ...r, changed: hBack1 !== hAbout, meta: await meta() })
  await page.screenshot({ path: path.join(artifacts, 'live-e2e-4-back-general.png') })
  if (!(hBack1 !== hAbout)) {
    log('BACK1 did not change frame; trying tap-mode back if needed')
  }
  await armClickImmediate(page)
  await page.locator('#btn-back').click()
  r = await readClickResult(page, 10000)
  await sleep(250)
  const hBack2 = await canvasHash(page)
  log('BACK2 latencyMs=' + r.latencyMs, 'changed=' + (hBack2 !== hBack1), 'equalsRoot=' + (hBack2 === hRoot), 'meta=' + await meta())
  result.steps.push({ step: 'back-general->root', ...r, changed: hBack2 !== hBack1, equalsRoot: hBack2 === hRoot, meta: await meta() })
  await page.screenshot({ path: path.join(artifacts, 'live-e2e-5-back-root.png') })

  // 4. Home button
  const tHome0 = Date.now()
  await page.locator('#btn-home').click()
  await page.waitForFunction(() => document.getElementById('meta').innerText.includes('Home screen'), null, { timeout: 8000, polling: 100 })
  const homeMs = Date.now() - tHome0
  await sleep(400)
  await page.screenshot({ path: path.join(artifacts, 'live-e2e-6-home.png') })
  log('HOME stateMs=' + homeMs, 'meta=' + await meta())
  result.steps.push({ step: 'home', stateMs: homeMs, meta: await meta() })

  // 5. Re-open Settings from Home icon (0.846, 0.479)
  const tRe0 = Date.now()
  await clickCanvasNorm(page, 0.846, 0.479)
  await page.waitForFunction(() => document.getElementById('meta').innerText.includes('Settings · ready'), null, { timeout: 300000, polling: 500 })
  await sleep(500)
  const reMs = Date.now() - tRe0
  const hResumed = await canvasHash(page)
  await page.screenshot({ path: path.join(artifacts, 'live-e2e-7-resumed.png') })
  log('RESUME ms=' + reMs, 'meta=' + await meta(), 'hash=' + hResumed)
  result.steps.push({ step: 'resume-settings', resumeMs: reMs, hash: hResumed, meta: await meta() })

  result.pageErrors = errors
  fs.writeFileSync(path.join(artifacts, 'live-e2e-result.json'), JSON.stringify(result, null, 2))
  console.log('E2E_RESULT ' + JSON.stringify(result, null, 2))
  await browser.close()
}
main().catch((e) => { console.error('E2E_FAIL', e?.stack || e); process.exit(1) })
