import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } })
  await page.goto('http://127.0.0.1:5174/ios/index.html')
  await page.evaluate(async () => {
    const { connectPointerInput } = await import('/ios/pointer-input.js')
    window.samples = []; window.acceptInput = true; window.inputReady = false
    connectPointerInput(document.querySelector('#display'), sample => {
      if (!window.acceptInput) return false
      window.samples.push(sample); return true
    }, () => window.inputReady)
  })
  const box = await page.locator('#display').boundingBox()
  const x = box.x + box.width / 2, bottom = box.y + box.height * .9, top = box.y + box.height * .3
  await page.mouse.click(x, bottom)
  assert.equal(await page.evaluate(() => window.samples.length), 0)
  await page.evaluate(() => { window.inputReady = true })
  console.log('Pointer input stays inactive until the guest display is ready.')
  await page.mouse.move(x, bottom)
  await page.mouse.down()
  await page.mouse.move(x, top, { steps: 12 })
  await page.mouse.up()
  let samples = await page.evaluate(() => window.samples)
  assert.equal(samples[0].phase, 1)
  assert.equal(samples.at(-1).phase, 3)
  assert(samples.filter(s => s.phase === 2).length >= 10)
  assert(samples.every(s => Math.abs(s.x - 16384) <= 1))
  assert(samples[0].y > 29000 && samples.at(-1).y < 10000)
  assert(samples.every(s => s.delay >= 0 && s.delay <= 100))
  console.log('Pointer drag reaches normalized guest coordinates with press, movement and release.')

  await page.evaluate(() => { window.samples = []; window.acceptInput = false })
  await page.mouse.move(x, bottom)
  await page.mouse.down()
  await page.mouse.move(x, top, { steps: 8 })
  await page.mouse.move(box.x + box.width + 50, box.y - 50)
  await page.mouse.up()
  assert.equal(await page.evaluate(() => window.samples.length), 0)
  await page.evaluate(() => { window.acceptInput = true })
  await page.waitForFunction(() => window.samples.at(-1)?.phase === 3)
  samples = await page.evaluate(() => window.samples)
  assert.deepEqual(samples.map(s => s.phase), [1, 2, 3])
  assert.equal(samples.at(-1).x, 32767)
  assert.equal(samples.at(-1).y, 0)
  console.log('Queue backpressure preserves release and pointer capture clamps outside-screen coordinates.')

  await page.evaluate(() => { window.samples = [] })
  await page.mouse.click(x, top, { button: 'right' })
  assert.equal(await page.evaluate(() => window.samples.length), 0)
  console.log('Secondary mouse buttons do not create phantom touches.')

  await page.mouse.move(x, bottom)
  await page.mouse.down()
  await page.evaluate(() => document.querySelector('#display').dispatchEvent(new PointerEvent('pointercancel', {
    pointerId: 1, clientX: 190, clientY: 500, isPrimary: true,
  })))
  await page.mouse.up()
  samples = await page.evaluate(() => window.samples)
  assert.deepEqual(samples.map(s => s.phase), [1, 3])
  console.log('Pointer cancellation releases the guest contact exactly once.')
} finally {
  await browser.close()
}
