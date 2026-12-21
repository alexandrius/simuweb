import { chromium } from 'playwright'

const url = process.env.UNKERNEL_BOOT_URL || 'http://127.0.0.1:5174/unkernel-boot.html'
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  page.on('console', m => console.log('console:', m.text()))
  page.on('pageerror', e => console.log('pageerror:', e.message))
  page.on('response', r => { if (r.status() >= 400) console.log('HTTP', r.status(), r.url()) })
  await page.goto(url)
  await page.waitForFunction(
    () => window.__boot && (window.__boot.done || window.__boot.text.includes('BROWSER_BOOT_OK')),
    null,
    { timeout: 240000 },
  ).catch(async (e) => {
    const b = await page.evaluate(() => window.__boot)
    console.log(b.text)
    console.error('WAIT FAILED:', e.message, 'error=', b.error)
    throw e
  })
  const boot = await page.evaluate(() => window.__boot)
  console.log(boot.text)
  if (!boot.text.includes('BROWSER_BOOT_OK')) {
    console.error('BOOT FAILED:', boot.error)
    process.exitCode = 1
  } else {
    console.log('BROWSER_BOOT_PASS')
  }
} finally {
  await browser.close()
}
