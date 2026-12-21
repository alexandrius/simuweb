import { once } from 'node:events'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const diskDirectory = join(root, '.simuweb-x86')
const images = [
  { name: 'ios-simulator-27.2-multicore.qcow2', snapshot: 'simuweb-multicore', paced: false },
  { name: 'ios-simulator-27.2-slim.qcow2', snapshot: 'simuweb-launch', paced: true },
  { name: 'ios-simulator-27.2.qcow2', snapshot: 'simuweb-launch', paced: true },
]

async function findDisk() {
  for (const { name, snapshot, paced } of images) {
    const path = join(diskDirectory, name)
    try {
      await access(path, constants.R_OK)
      return { path, snapshot, paced }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  throw new Error(`No prepared simulator disk found in ${diskDirectory}`)
}

async function launchSimulator() {
  const { path: disk, snapshot, paced } = await findDisk()
  const server = await createServer({ root, logLevel: 'warn', server: { host: '127.0.0.1', port: 0 } })
  try {
    await server.listen()
    const { port } = server.httpServer.address()
    const url = `http://127.0.0.1:${port}/simulator/host.html`
    const context = await chromium.launchPersistentContext('', {
      headless: false,
      viewport: null,
      args: [`--app=${url}`],
      ignoreDefaultArgs: ['about:blank'],
    })
    try {
      const page = context.pages()[0] ?? await context.waitForEvent('page')
      const closed = once(page, 'close')
      try {
        await page.waitForURL(url, { waitUntil: 'domcontentloaded' })
        await page.locator('#disk').setInputFiles(disk)
        await page.locator('#ram').selectOption('8192')
        await page.locator('#cpus').selectOption('4')
        await page.locator('#snapshot').check()
        await page.locator('#snapshot-name').fill(snapshot)
        await page.locator('#ethernet').check()
        await page.locator('#paced').setChecked(paced)
        await page.locator('#boot').click()
        console.log(`Resuming iOS Simulator 27.2 from ${disk}.`)
        console.log('Close the simulator window or press Ctrl+C to exit.')

        const status = await page.waitForFunction(() => {
          if (document.querySelector('#log').textContent.includes('SIMUWEB_SNAPSHOT_RESUMED')) return { resumed: true }
          if (!document.querySelector('#boot').disabled) return { error: document.querySelector('#status').textContent }
        }, undefined, { polling: 1000, timeout: 0 })
        const result = await status.jsonValue()
        if (result.error) throw new Error(result.error)
        console.log('Snapshot resumed.')
        await closed
      } catch (error) {
        if (!page.isClosed()) throw error
      }
    } finally {
      await context.close()
    }
  } finally {
    await server.close()
  }
}

try {
  await launchSimulator()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
