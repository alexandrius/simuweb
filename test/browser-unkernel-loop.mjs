import { chromium } from 'playwright'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'

const url = process.env.LOOP_URL || 'http://127.0.0.1:5180/unkernel-loop.html'
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  page.on('console', m => console.log('console:', m.text()))
  page.on('pageerror', e => console.log('pageerror:', e.message))
  page.on('response', r => { if (r.status() >= 400) console.log('HTTP', r.status(), r.url()) })
  await page.goto(url)
  await page.waitForFunction(() => window.__l && (window.__l.loopStarted || window.__l.done), null, { timeout: 240000 })
  const early = await page.evaluate(() => window.__l)
  if (!early.loopStarted) {
    const dbg = await page.evaluate(() => ({
      keys: [...window.__work.mem.keys()],
      started: window.__work.mem.get('/loop.started') ? window.__work.mem.get('/loop.started')[0] : null,
      lines: (window.__l.text || '').split('\n').filter(l => /SIMUWEB_LOOP_STARTED|SIMUWEB_LOOP_ERR|SIMUWEB_FPS/.test(l)),
    }))
    console.log(JSON.stringify(dbg, null, 2))
    console.error('LOOP NEVER STARTED')
    throw new Error('loop not started')
  }
  await page.waitForTimeout(5000)
  await page.locator('#canvas').click({ position: { x: 80, y: 120 } }).catch(async () => {
    await page.locator('#canvas').click()
  })
  await page.waitForFunction(
    () => window.__l && (window.__l.done || window.__l.text.includes('BROWSER_LOOP_DONE')),
    null,
    { timeout: Number(process.env.LOOP_WAIT_MS || 360000) },
  ).catch(async (e) => {
    const d = await page.evaluate(() => window.__l)
    console.log((d.text || '').slice(-12000))
    console.error('WAIT FAILED:', e.message, 'error=', d.error)
    throw e
  })
  const d = await page.evaluate(() => window.__l)
  console.log((d.text || '').slice(-12000))
  fs.mkdirSync('artifacts', { recursive: true })
  fs.writeFileSync('artifacts/browser-uikit-loop.log', d.text || '')
  if (d.ringB64) fs.writeFileSync('artifacts/browser-simfb.ring', Buffer.from(d.ringB64, 'base64'))
  await page.locator('#canvas').screenshot({ path: 'artifacts/browser-uikit-loop.png' }).catch(() => {})
  const m = /SIMUWEB_FPS frames=(\d+) distinct=(\d+) sec=([\d.]+) fps=([\d.]+) tap_ms=([\d.]+)/.exec(d.text)
  if (!m) {
    console.error('NO SIMUWEB_FPS; ring bytes=', d.ring)
    process.exitCode = 1
  } else {
    const [, frames, distinct, sec, fps, tap] = m
    console.log(`BROWSER_LOOP frames=${frames} distinct=${distinct} sec=${sec} fps=${fps} tap_ms=${tap} ring=${d.ring}`)
    console.log(`BROWSER_CLICK tap→frame ms=${d.browserTapMs === undefined ? 'missing' : d.browserTapMs.toFixed(1)}`)
    if (+frames < 300 || +distinct < 300 || +sec < 30 || +fps < 10 || +tap >= 500 || d.browserTapMs === undefined || d.browserTapMs >= 500) process.exitCode = 1
    else {
      console.log('BROWSER_LOOP_PASS')
      try {
        console.log(execFileSync('python3', ['scripts/verify-uikit-loop.py', 'artifacts/browser-uikit-loop.log', 'artifacts/browser-simfb.ring'], { encoding: 'utf8' }))
      } catch (e) { console.error('VERIFIER FAILED\n' + e.stdout); process.exitCode = 1 }
    }
  }
} finally {
  await browser.close()
}
