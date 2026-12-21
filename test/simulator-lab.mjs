import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { loadMachO } from '../public/simulator/macho.js'

const bundled = new Uint8Array(await readFile(new URL('../public/simulator/sample.macho', import.meta.url)))
const program = loadMachO(bundled)
assert(program.entry >= program.base && program.entry < program.limit)
assert.equal(program.minimum, '17.0.0')
assert.throws(() => loadMachO(bundled.subarray(0, 40)), /load-command table/)

function mutateCommand(command, relativeOffset, value) {
  const bytes = bundled.slice()
  const view = new DataView(bytes.buffer)
  const end = 32 + view.getUint32(20, true)
  for (let at = 32; at < end; at += view.getUint32(at + 4, true)) {
    if (view.getUint32(at, true) === command) {
      view.setUint32(at + relativeOffset, value, true)
      return bytes
    }
  }
  throw new Error(`Missing test load command ${command}`)
}

assert.throws(() => loadMachO(mutateCommand(0x32, 8, 2)), /must target iOS Simulator/)
assert.throws(() => loadMachO(mutateCommand(0x05, 272, 0x43000000)), /entry point must be in executable code/)
assert.throws(() => loadMachO(mutateCommand(0x1b, 0, 0x0e)), /Unsupported Mach-O load command/)

const origin = process.env.SIMUWEB_LAB_URL || 'http://127.0.0.1:5174'
const browser = await chromium.launch()
try {
  const context = await browser.newContext()
  const external = []
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue()
    external.push(route.request().url())
    return route.abort()
  })
  const page = await context.newPage()
  const failures = []
  page.on('pageerror', error => failures.push(error.message))
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  await page.getByRole('link', { name: 'Open web Simulator lab' }).click()
  await page.waitForURL('**/simulator/index.html')
  assert(await page.evaluate(() => crossOriginIsolated))

  for (let run = 0; run < 2; run++) {
    await page.getByRole('button', { name: 'Run sample' }).click()
    await page.getByRole('status').getByText('Exited with status 0').waitFor({ timeout: 20000 })
    assert.match(await page.getByRole('log').textContent(), /Hello from an ARM64 iOS Simulator executable\.\nOK/)
  }
  assert.deepEqual(failures, [])
  assert.deepEqual(external, [])
  console.log('The Simulator Mach-O ran twice in Chromium and exited with status 0.')
} finally {
  await browser.close()
}
