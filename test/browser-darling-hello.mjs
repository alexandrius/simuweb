import { chromium } from 'playwright'

const url = process.env.DARLING_URL || 'http://127.0.0.1:5180/unkernel-darling.html'
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  page.on('console', m => { const t = m.text(); if (!t.startsWith('[page]')) console.log('console:', t) })
  page.on('pageerror', e => console.log('pageerror:', e.message))
  page.on('response', r => { if (r.status() >= 400) console.log('HTTP', r.status(), r.url()) })
  await page.goto(url)
  await page.waitForFunction(
    () => window.__d && (window.__d.done || window.__d.text.includes('BROWSER_DARLING_DONE')),
    null,
    { timeout: Number(process.env.DARLING_WAIT_MS || 300000) },
  ).catch(async (e) => {
    const d = await page.evaluate(() => window.__d)
    console.log((d.text || '').slice(-8000))
    console.error('WAIT FAILED:', e.message, 'error=', d.error)
    throw e
  })
  const d = await page.evaluate(() => window.__d)
  console.log((d.text || '').slice(-8000))
  if (!/hello ios simulator/.test(d.text) || !/hello-status=0/.test(d.text)) {
    console.error('DARLING HELLO FAILED')
    process.exitCode = 1
  } else {
    console.log('BROWSER_DARLING_HELLO_PASS')
  }
} finally {
  await browser.close()
}
