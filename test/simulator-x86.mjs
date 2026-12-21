import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const disk = process.argv[2]
const options = process.argv.slice(3)
const touchTest = options.includes('--touch')
const snapshot = options.includes('--snapshot')
const ethernet = options.includes('--ethernet')
const paced = options.includes('--paced')
const appIcon = process.env.SIMUWEB_X86_APP_ICON?.split(',').map(Number)
const snapshotName = process.env.SIMUWEB_X86_SNAPSHOT
if (!disk || options.some(option => !['--touch', '--snapshot', '--ethernet', '--paced'].includes(option))) {
  throw new Error('Usage: node test/simulator-x86.mjs <Linux disk image> [--touch] [--snapshot] [--ethernet] [--paced]')
}
if (appIcon && (!touchTest || appIcon.length !== 2 || !appIcon.every(value => value > 0 && value < 1))) {
  throw new Error('SIMUWEB_X86_APP_ICON requires --touch and two comma-separated canvas coordinates between 0 and 1.')
}
if (snapshotName && !snapshot) throw new Error('SIMUWEB_X86_SNAPSHOT requires --snapshot.')

const url = new URL('/simulator/host.html', process.env.SIMUWEB_LAB_URL || 'http://127.0.0.1:5174')
const browser = await chromium.launch()
const context = await browser.newContext()
const external = []
await context.route('**/*', route => {
  if (new URL(route.request().url()).origin === url.origin) return route.continue()
  external.push(route.request().url())
  return route.abort()
})
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
const ready = snapshot ? /SIMUWEB_SNAPSHOT_RESUMED/ : /systemd\[1\]: Detected architecture x86-64/
const logPath = process.env.SIMUWEB_X86_LOG
const bootTimeout = 15 * 60 * 1000
const touchTimeout = 25 * 60 * 1000
const saveLog = async () => {
  if (!logPath) return
  const output = await page.locator('#log').textContent({ timeout: 2000 })
  const status = await page.locator('#status').textContent({ timeout: 2000 })
  await writeFile(logPath, `${status}\n${output}`)
}
let capture

async function clickScreen(canvas, x, y) {
  const box = await canvas.boundingBox()
  assert(box, 'The guest display must be visible before clicking it.')
  await canvas.click({ position: { x: box.width * x, y: box.height * y }, delay: 100 })
}

function findAppRegion(afterTap) {
  const boot = document.querySelector('#boot')
  if (!boot.disabled) throw Error(document.querySelector('#status').textContent)
  const screen = document.querySelector('#screen')
  const { width, height } = screen
  const { data } = screen.getContext('2d').getImageData(0, 0, width, height)
  let left = width, top = height, right = 0, bottom = 0, count = 0
  for (let y = 0; y < height; y += 6) {
    for (let x = 0; x < width; x += 6) {
      const at = (y * width + x) * 4
      const r = data[at], g = data[at + 1], b = data[at + 2]
      const matches = afterTap
        ? r < 48 && g > 108 && g < 176 && b > 63 && b < 120
        : r < 58 && g > 44 && g < 94 && b > 119 && b < 182
      if (!matches) continue
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x)
      bottom = Math.max(bottom, y)
      count++
    }
  }
  const area = (right - left) * (bottom - top)
  if (right - left < 150 || bottom - top < 250 || count * 36 < area / 2) return false
  return { x: (left + right) / (2 * width), y: (top + bottom) / (2 * height) }
}

async function waitForAppColor(touched) {
  const result = await page.waitForFunction(findAppRegion, touched, { timeout: touchTimeout, polling: 2000 })
  return result.jsonValue()
}

try {
  await page.goto(url.href)
  assert(await page.evaluate(() => crossOriginIsolated))
  await page.locator('#disk').setInputFiles(disk)
  await page.locator('#cpus').selectOption(touchTest ? '4' : '1')
  if (touchTest) await page.locator('#ram').selectOption('8192')
  if (snapshot) {
    await page.locator('#snapshot').check()
    if (snapshotName) await page.getByLabel('Snapshot name').fill(snapshotName)
  }
  if (ethernet) await page.locator('#ethernet').check()
  if (paced) await page.getByLabel('Pace guest clock').check()
  await page.getByRole('button', { name: 'Boot Linux' }).click()
  if (logPath) capture = setInterval(() => saveLog().catch(() => {}), 5000)
  await page.waitForFunction(pattern => {
    const output = document.querySelector('#log').textContent
    return new RegExp(pattern).test(output) || output.includes('Kernel panic') || !document.querySelector('#boot').disabled
  }, ready.source, { timeout: bootTimeout, polling: 1000 })

  const output = await page.getByRole('log').textContent()
  assert.doesNotMatch(output, /Kernel panic/)
  assert.match(output, ready, await page.getByRole('status').textContent())
  if (snapshot) assert.doesNotMatch(output, /Linux version/)
  else assert.match(output, /Linux version/)
  await page.waitForFunction(() => {
    const screen = document.querySelector('#screen')
    const image = screen.getContext('2d').getImageData(0, 0, screen.width, screen.height)
    return image.data.some((channel, index) => index % 4 !== 3 && channel > 0)
  })
  console.log(snapshot ? 'Chromium resumed the saved x86-64 Linux VM.'
    : 'An x86-64 Linux guest reached userspace and rendered its display in Chromium.')
  if (touchTest) {
    await context.setOffline(true)
    const canvas = page.locator('#screen')
    if (appIcon) {
      assert.equal(await page.evaluate(findAppRegion, false), false, 'The app must be closed before opening it from Home.')
      await clickScreen(canvas, ...appIcon)
    }
    const center = await waitForAppColor(false)
    if (appIcon) console.log('The UIKit app opened from its Home screen icon in offline Chromium.')
    const tapStarted = performance.now()
    await clickScreen(canvas, center.x, center.y)
    await waitForAppColor(true)
    const tapSeconds = ((performance.now() - tapStarted) / 1000).toFixed(1)
    const screenshot = process.env.SIMUWEB_X86_SCREENSHOT
    if (screenshot) await canvas.screenshot({ path: screenshot })
    console.log(`The UIKit app updated in ${tapSeconds} s after the browser click.`)
  }
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.getByRole('status').getByText('Stopped', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
} finally {
  clearInterval(capture)
  await saveLog().catch(() => {})
  await browser.close()
}
