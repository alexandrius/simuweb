// Guest internet + BrowserDemo smoke test:
//   - the restored snapshot has unkernel's kwnet device (MAC) restored via the
//     same-origin Wisp proxy (/live/wisp)
//   - guest CLI reaches https://example.com
//   - BrowserDemo.app (real Xcode-built UIKit app) fetches the page from inside
//     the iOS Simulator guest and logs HTTP 200
//   - clicking its URL field and typing with the browser keyboard edits the
//     field via the simulator's simax first-responder socket (backspace + Return)
//
//   node test/lean-network-browser.mjs
//
// Env: LIVE_URL (default http://127.0.0.1:5192/live.html?setup=0)
import { chromium } from 'playwright'
import assert from 'node:assert/strict'

const URL = process.env.LIVE_URL || 'http://127.0.0.1:5192/live.html?setup=0'
const browser = await chromium.launch({ headless: true, channel: 'chrome', args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(e.message))

try {
  await page.goto(URL)
  await page.waitForFunction(() => window.__live?.stage === 'live' || window.__live?.stage === 'error', null, { timeout: 150000 })
  await page.waitForFunction(() => window.__live?.stage === 'live', null, { timeout: 10000 })
  const net = await page.evaluate(() => window.__live?.net || null)
  assert.ok(net && /^[0-9a-f:]{17}$/.test(net.mac), 'snapshot did not restore with a kwnet device: ' + JSON.stringify(net))
  console.log('NET_DEVICE_OK', JSON.stringify(net))

  // 1. Guest Linux CLI has eth0/DNS and reaches the public internet.
  const cli = await page.evaluate(async () => {
    const l = window.__live
    const ip = await l.exec('ip -4 addr show eth0; echo ---; ip route; echo ---; cat /etc/resolv.conf', 15000)
    const req = await l.exec("curl -fsS -m 20 -o /tmp/netprobe.html -w 'HTTP=%{http_code} BYTES=%{size_download}\\n' https://example.com/ && grep -o '<title>[^<]*' /tmp/netprobe.html | head -1", 30000)
    return { ip: ip.stdout || '', curl: req.stdout || '', err: (ip.stderr || '') + (req.stderr || ''), code: req.exitCode }
  })
  assert.match(cli.ip, /10\.0\.2\.15\/24/, 'guest eth0 did not get its DHCP address:\n' + cli.ip)
  assert.match(cli.ip, /default via 10\.0\.2\.2/, 'guest has no default route:\n' + cli.ip)
  assert.match(cli.curl, /HTTP=200/, 'guest curl did not reach example.com:\n' + cli.curl + '\n' + cli.err)
  assert.match(cli.curl, /<title>Example Domain/, 'guest curl did not receive the example.com page:\n' + cli.curl)
  console.log('GUEST_INTERNET_OK', cli.curl.trim().replace(/\n/g, ' | '))

  // 2. Launch the Xcode-built BrowserDemo from the home screen and wait for
  //    its in-simulator URLSession fetch to complete.
  await page.locator('.home-app[data-deploy-builtin="BrowserDemo.app"]').click()
  await page.waitForFunction(() => window.__live?.view === 'app' && window.__live?.frontPid > 0, null, { timeout: 120000 })
  let appLog = ''
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    appLog = await page.evaluate(async () => {
      const r = await window.__live.exec("tr -d '\\000' < /work/apperr.log | grep -a BROWSER_DEMO | tail -20", 10000)
      return (r.stdout || '') + (r.stderr || '')
    })
    if (appLog.includes('BROWSER_DEMO ok') || /BROWSER_DEMO error/.test(appLog)) break
    await page.waitForTimeout(500)
  }
  assert.match(appLog, /BROWSER_DEMO ok url=https:\/\/example\.com\/ status=200 bytes=\d+/, 'BrowserDemo did not fetch example.com:\n' + appLog)
  assert.match(appLog, /Example Domain|<!doctype html>/i, 'BrowserDemo did not receive HTML body:\n' + appLog)
  const state = await page.evaluate(() => ({ view: window.__live.view, frontPid: window.__live.frontPid, frontBundle: window.__live.frontBundle }))
  assert.ok(state.frontPid > 0, 'BrowserDemo is not frontmost: ' + JSON.stringify(state))
  assert.deepEqual(pageErrors, [])
  console.log('BROWSER_APP_OK', state.frontBundle, state.frontPid, appLog.trim().split('\n').pop())

  // 3. Click the URL field, type with the browser keyboard, backspace over a
  //    character, and press Return: the simulator's first responder receives
  //    the edits through the patched simax socket and loads the edited URL.
  const box = await page.locator('#screen').boundingBox()
  await page.mouse.click(box.x + box.width * 0.50, box.y + box.height * 0.151)
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'screen', 'clicking the simulator did not focus its canvas')
  await page.keyboard.type('?kbd=1x', { delay: 50 })
  await page.waitForTimeout(400)
  await page.keyboard.press('Backspace')
  await page.waitForTimeout(300)
  await page.keyboard.press('Enter')
  let kbdLog = ''
  const kbdDeadline = Date.now() + 45000
  while (Date.now() < kbdDeadline) {
    kbdLog = await page.evaluate(async () => {
      const r = await window.__live.exec("tr -d '\\000' < /work/apperr.log | grep -a BROWSER_DEMO | tail -20", 10000)
      return (r.stdout || '') + (r.stderr || '')
    })
    if (/BROWSER_DEMO ok url=https:\/\/example\.com\/\?kbd=1 status=200/.test(kbdLog)) break
    await page.waitForTimeout(500)
  }
  assert.match(kbdLog, /BROWSER_DEMO load url=https:\/\/example\.com\/\?kbd=1/, 'keyboard edits did not reach the URL field / Return:\n' + kbdLog)
  assert.match(kbdLog, /BROWSER_DEMO ok url=https:\/\/example\.com\/\?kbd=1 status=200/, 'edited URL did not load through URLSession:\n' + kbdLog)
  assert.ok((await page.evaluate(() => window.__live?.keyCount || 0)) >= 9, 'browser keys were not mapped to simulator input')
  assert.deepEqual(pageErrors, [])
  console.log('KEYBOARD_OK', 'https://example.com/?kbd=1', 'keyCount=' + await page.evaluate(() => window.__live?.keyCount))
} catch (e) {
  const tail = await page.evaluate(() => ({
    log: window.__live?.text?.split('\n').slice(-25).join('\n'),
    net: window.__live?.net,
    view: window.__live?.view,
    front: window.__live?.frontBundle,
  })).catch(() => null)
  const appLog = await page.evaluate(async () => {
    try {
      const r = await window.__live.exec("tr -d '\\000' < /work/apperr.log | tail -20", 8000)
      return (r.stdout || '') + (r.stderr || '')
    } catch { return '' }
  }).catch(() => '')
  console.error('NET_TEST_FAILED:', e?.message || e)
  if (tail) console.error('STATE:\n' + JSON.stringify(tail, null, 2))
  if (appLog) console.error('APPERR:\n' + appLog)
  throw e
} finally {
  await browser.close()
}
