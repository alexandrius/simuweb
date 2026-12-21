import { chromium } from 'playwright'
import fs from 'node:fs'

const url = process.env.LIVE_URL || 'http://127.0.0.1:5180/unkernel-live.html'
const secs = Number(process.env.LIVE_SECS || 180)
const hold = Number(process.env.LIVE_HOLD || 0)
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  page.on('console', m => console.log('console:', m.text()))
  page.on('pageerror', e => console.log('pageerror:', e.message))
  page.on('response', r => { if (r.status() >= 400) console.log('HTTP', r.status(), r.url()) })
  await page.goto(url)
  await page.waitForFunction(
    () => window.__live && (window.__live.done || window.__live.error),
    null,
    { timeout: (secs + hold + 180) * 1000 },
  ).catch(async (e) => {
    const d = await page.evaluate(() => window.__live).catch(() => null)
    console.log((d?.text || '').slice(-20000))
    console.error('WAIT FAILED:', e.message, 'error=', d?.error)
    throw e
  })
  const d = await page.evaluate(() => window.__live)
  console.log((d.text || '').slice(-40000))
  fs.mkdirSync('artifacts', { recursive: true })
  fs.writeFileSync('artifacts/browser-live.log', d.text || '')
  await page.locator('#canvas').screenshot({ path: 'artifacts/browser-live.png' }).catch(() => {})
  console.log(`LIVE_RING bytes=${d.ring ?? 0} seq=${d.ringSeq ?? 0} frame=${d.frame ?? false} isolated=${d.isolated} transport=${d.transport} cpus=${d.cpus} error=${d.error || ''}`)
  const frames = (d.text || '').match(/simfb: frame/g)
  console.log(`LIVE_FRAMES ${frames ? frames.length : 0}`)
  try {
    const st = await (await fetch(new URL('/fs/stats', url))).json()
    console.log(`LIVE_FS_STATS reads=${st.read} readBytes=${st.readBytes} stat=${st.stat} list=${st.list}`)
    for (const t of (st.top || []).slice(0, 8)) console.log(`LIVE_FS_TOP ${t.bytes} ${t.count} ${t.path}`)
  } catch (e) {
    console.log('LIVE_FS_STATS unavailable:', e.message)
  }
  if (!frames || !frames.length || !d.ringSeq) process.exitCode = 1
  else console.log('BROWSER_LIVE_PASS')
} finally {
  await browser.close()
}
