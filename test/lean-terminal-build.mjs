// Classic in-tab host terminal (?setup=0) + xcodebuild -> auto-deploy smoke test:
//   open Terminal panel -> real local shell over WebSocket -> `simuweb build`
//   runs xcodebuild for the iOS Simulator, ships the .app to this tab, deploys
//   and launches it; `simuweb run` relaunches in the reused slot.
//
//   node test/lean-terminal-build.mjs
//
// Env: LIVE_URL (default http://127.0.0.1:5192/live.html?setup=0)
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const URL = process.env.LIVE_URL || 'http://127.0.0.1:5192/live.html?setup=0'
const PLAYGROUND = path.join(ROOT, 'artifacts/demo-apps/Playground.app')
const browser = await chromium.launch({ headless: true, channel: 'chrome', args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist'] })
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(e.message))
const termText = () => page.evaluate(() => window.__live.getTerminalText?.() || '')
const typeCmd = async (cmd) => {
  await page.locator('#terminal').click({ position: { x: 300, y: 240 } })
  await page.keyboard.type(cmd, { delay: 3 })
  await page.keyboard.press('Enter')
}

try {
  await page.goto(URL)
  await page.waitForFunction(() => window.__live?.stage === 'live' || window.__live?.stage === 'error', null, { timeout: 150000 })
  await page.waitForFunction(() => window.__live?.stage === 'live' && window.__live?.runBridgeReady === true, null, { timeout: 10000 })

  // 1. Open the terminal and verify it is a real local shell with the CLI on PATH.
  await page.locator('#term-toggle').click()
  await page.waitForFunction(() => window.__live?.terminalConnected === true, null, { timeout: 15000 })
  await page.waitForFunction(() => document.body.classList.contains('terminal-open'), null, { timeout: 5000 })
  await page.waitForTimeout(700)
  await typeCmd('echo TERM_PROBE_$((6*7)); pwd; which simuweb; which xcodebuild; xcodebuild -version')
  await page.waitForFunction(() => {
    const t = window.__live.getTerminalText?.() || ''
    return t.includes('TERM_PROBE_42') && /Xcode\s+\d/.test(t)
  }, null, { timeout: 15000 })
  const probe = await termText()
  assert.match(probe, /TERM_PROBE_42/, 'terminal did not echo shell output')
  assert.ok(probe.includes(ROOT), 'terminal is not in the repo root: ' + probe.slice(-300))
  assert.ok(probe.includes('scripts/bin/simuweb'), 'simuweb helper is not on PATH')
  assert.match(probe, /xcodebuild/, 'xcodebuild is not on PATH')
  assert.match(probe, /Xcode\s+\d/, 'xcodebuild -version did not run in the terminal')
  console.log('TERMINAL_OK')

  // 2. Build a sample with xcodebuild inside the terminal; the CLI registers
  //    the built .app and this tab deploys + launches it.
  await typeCmd('simuweb build samples/Playground')
  await page.waitForFunction(() => {
    const t = window.__live.getTerminalText?.() || ''
    return t.includes('simuweb: built') || /xcodebuild failed|simuweb:.*error/i.test(t)
  }, null, { timeout: 180000 })
  const builtLog = await termText()
  assert.ok(builtLog.includes('BUILD SUCCEEDED'), 'xcodebuild did not succeed: ' + builtLog.slice(-500))
  assert.ok(builtLog.includes('simuweb: built'), 'simuweb build did not report a product')
  await page.waitForFunction(() => window.__live?.view === 'app' && window.__live?.frontBundle === 'com.apple.mobilesafari', null, { timeout: 60000 })
  const first = await page.evaluate(() => {
    const l = window.__live
    return {
      pid: l.frontPid,
      slots: [...l.deployedSlots.keys()],
      icons: [...document.querySelectorAll('.home-app')].map((b) => b.dataset.name),
      launches: (l.text.match(/\[app\] Playground front pid=/g) || []).length,
    }
  })
  assert.ok(first.pid > 0, 'built app did not launch')
  assert.deepEqual(first.slots, ['com.apple.mobilesafari'])
  assert.equal(first.icons.filter((n) => n === 'Playground').length, 1, 'expected one Playground home icon')
  console.log('XCODEBUILD_RUN_OK pid', first.pid)

  // 3. `simuweb run` a local .app: should kill the old process, reuse the slot
  //    and home icon, and relaunch with a new pid.
  await typeCmd(`simuweb run ${PLAYGROUND}`)
  await page.waitForFunction((prevPid) => {
    const l = window.__live
    return l?.view === 'app' && l?.frontBundle === 'com.apple.mobilesafari' && l?.frontPid && l.frontPid !== prevPid
  }, first.pid, { timeout: 60000 })
  const second = await page.evaluate(() => {
    const l = window.__live
    return {
      pid: l.frontPid,
      slots: [...l.deployedSlots.keys()],
      icons: [...document.querySelectorAll('.home-app')].map((b) => b.dataset.name),
      report: l.text.split('\n').slice(-12),
    }
  })
  assert.notEqual(second.pid, first.pid, 'relaunch did not replace the old app process')
  assert.deepEqual(second.slots, ['com.apple.mobilesafari'], 'relaunch leaked into another slot')
  assert.equal(second.icons.filter((n) => n === 'Playground').length, 1, 'relaunch duplicated the home icon')
  assert.deepEqual(pageErrors, [])
  console.log('TERMINAL_BUILD_OK pid', first.pid, '->', second.pid)
} catch (e) {
  const tail = await termText().catch(() => '')
  console.error('TERMINAL_TEST_FAILED:', e?.message || e)
  console.error('TERMINAL_TAIL:\n' + tail.split('\n').slice(-30).join('\n'))
  throw e
} finally {
  await browser.close()
}
