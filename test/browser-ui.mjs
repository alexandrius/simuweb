import { chromium } from 'playwright'

const url = process.env.UI_URL || 'http://127.0.0.1:5174/?view=browser'
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  page.on('pageerror', (e) => console.log('pageerror:', e.message))
  page.on('console', (m) => { if (m.type() === 'error') console.log('console:', m.text()) })
  await page.goto(url)
  await page.getByRole('button', { name: 'Browser UIKit' }).click()
  await page.waitForSelector('.browser-actions')
  await page.locator('.browser-actions button', { hasText: 'Boot runtime' }).click()
  await page.waitForFunction(
    () => [...document.querySelectorAll('.browser-actions button')].some((b) => b.textContent?.includes('Run 30 s') && !b.disabled),
    null,
    { timeout: 240000 },
  )
  console.log('READY')
  await page.waitForFunction(() => {
    const b = [...document.querySelectorAll('.browser-actions button')].find((x) => x.textContent?.trim() === 'Tap')
    return b && !b.disabled
  }, null, { timeout: 240000 })
  await page.getByRole('button', { name: 'Tap', exact: true }).click()
  await page.waitForFunction(
    () => document.body.innerText.includes('Complete') || document.body.innerText.includes('Run failed'),
    null,
    { timeout: 180000 },
  )
  await page.waitForTimeout(1000)
  const text = await page.evaluate(() => document.body.innerText)
  const metrics = await page.locator('.browser-metrics').innerText()
  await page.screenshot({ path: 'artifacts/browser-ui.png', fullPage: true })
  console.log(metrics)
  const m = /FPS\s+([\d.]+)[\s\S]*?FRAMES\s+(\d+)[\s\S]*?DISTINCT\s+(\d+)/i.exec(metrics)
  if (!m) { console.error('UI METRICS MISSING'); process.exitCode = 1 }
  else {
    const [, fps, frames, distinct] = m
    const tm = /TAP \(FIXTURE\)\s+([\d.]+) ms/i.exec(metrics)
    const tap = tm ? Number(tm[1]) : null
    console.log(`UI_RESULT fps=${fps} frames=${frames} distinct=${distinct} tap=${tap}`)
    if (+fps < 10 || +frames < 300 || +distinct < 300 || tap === null || tap >= 500) process.exitCode = 1
    else console.log('BROWSER_UI_PASS')
  }
} finally {
  await browser.close()
}
