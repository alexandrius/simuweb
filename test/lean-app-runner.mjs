// Browser-native lean app-runner verification using a snapshot with the current demos:
// fake home screen -> launch preloaded Xcode sample apps through the lean host
// -> real compositor frames -> simhid touch -> UIKit push/back -> Home -> fast resume.
//
//   node test/lean-app-runner.mjs
//
// Env: LIVE_URL, OUT_DIR, UIKIT_BINARY (install the built binary in this test tab)
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const URL = process.env.LIVE_URL || 'http://127.0.0.1:5192/live.html?setup=0'
const OUT = process.env.OUT_DIR || '/tmp/opencode'
const browser = await chromium.launch({ headless: true, channel: 'chrome', args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist'] })
const installUIKit = async (page, binary) => {
  const encoded = (await readFile(binary)).toString('base64')
  const result = await page.evaluate(async (encoded) => {
    const live = window.__live
    const replacement = '/demo-apps/UIKitDemo.app/UIKitDemo.test'
    const file = await live.workFs.create(replacement, 0o755)
    try {
      await file.write(0, Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)))
    } finally {
      await file.close()
    }
    const slot = '/runtime/Applications/Batteries.app/Batteries'
    return await live.exec(`
sudo -n nsenter -t ${live.ldPid} -m -- mount --bind /work${replacement} ${slot} || exit
for pid in $(ps -ww -eo pid,comm,args | awk '$2 == "mldr" && $3 == "/Volumes/SystemRoot${slot}" { print $1 }'); do
  sudo -n kill -9 "$pid" || exit
done
`, 10000)
  }, encoded)
  assert.equal(result.exitCode, 0, result.stderr)
  await page.waitForTimeout(1000)
}
const ex = async (page, cmd, ms = 15000) => {
  try {
    const r = await page.evaluate(([c, t]) => window.__live.exec(c, t), [cmd, ms])
    return (r.stdout || '') + (r.stderr ? '\n[stderr] ' + r.stderr : '')
  } catch (e) { return '[exec error] ' + (e?.message || e) }
}
const st = (page) => page.evaluate(() => {
  const l = window.__live
  const r = l.ring
  let seq = 0, latest = 0
  if (r && l.memory) { const c = new Int32Array(l.memory, r.offset, 16); seq = c[8] >>> 0; latest = c[10] >>> 0 }
  return { stage: l.stage, view: l.view, host: l.host, ctlReady: l.ctlReady, frontBundle: l.frontBundle, frontPid: l.frontPid, restoreMs: l.restoreMs, seq, latest, draws: l.draws, snaps: l.snaps || 0, fps: l.fps, error: l.error }
})
const waitView = async (page, view, ms) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const s = await st(page)
    if (s.view === view) return Date.now() - t0
    await page.waitForTimeout(200)
  }
  return -1
}
const shot = async (page, name) => { await page.locator('#device').screenshot({ path: `${OUT}/${name}.png` }) }
const tapCanvas = async (page, x, y) => {
  const box = await page.locator('#screen').boundingBox()
  await page.mouse.move(box.x + box.width * x, box.y + box.height * y)
  await page.mouse.down()
  await page.waitForTimeout(70)
  await page.mouse.up()
}
const clickHome = async (page) => {
  await page.locator('#home-indicator').click()
  return await waitView(page, 'home', 12000)
}
const waitForUIKit = async (page, screen) => {
  await page.waitForFunction((screen) => {
    const canvas = document.querySelector('#screen')
    const ctx = canvas.getContext('2d')
    const rgb = (x, y) => ctx.getImageData(Math.floor(x * canvas.width), Math.floor(y * canvas.height), 1, 1).data
    const [r, g, b] = rgb(.5, .30)
    if (screen === 'green') return g > 150 && g > r + 50 && g > b + 50
    if (screen === 'blue') return b > 180 && b > g + 50 && r < 80
    if (r < 245 || g < 245 || b < 245) return false
    // Require both the label and the blue Back control on the white detail page.
    const hasInk = (x, y, w, h, matches) => {
      const pixels = ctx.getImageData(Math.floor(x * canvas.width), Math.floor(y * canvas.height),
        Math.floor(w * canvas.width), Math.floor(h * canvas.height)).data
      for (let i = 0; i < pixels.length; i += 4) {
        if (matches(pixels[i], pixels[i + 1], pixels[i + 2])) return true
      }
      return false
    }
    return hasInk(.25, .21, .50, .06, (r, g, b) => r < 80 && g < 80 && b < 80) &&
      hasInk(.40, .34, .20, .04, (r, g, b) => r < 80 && b > g + 50)
  }, screen, { polling: 100, timeout: 12000 })
}
const waitSnap = async (page, prev, timeout = 10000, count = 1) => {
  const t0 = Date.now()
  await page.waitForFunction(([prev, count]) => (window.__live.snaps || 0) >= prev + count, [prev, count], { polling: 50, timeout })
  return Date.now() - t0
}
const waitForUIKitStable = async (page, screen) => {
  await waitForUIKit(page, screen)
  // Let the delayed cleanup composite (0.3 s) land, then confirm the pixel.
  await page.waitForTimeout(600)
  await waitForUIKit(page, screen)
}
const waitDraw = async (page, draws, ms = 8000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const s = await st(page)
    if (s.draws > draws) return Date.now() - t0
    await page.waitForTimeout(100)
  }
  return -1
}

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  page.on('pageerror', (e) => console.log('pageerror', e.message))
  const t0 = Date.now()
  await page.goto(URL)
  await page.waitForFunction(() => window.__live?.stage === 'live' || window.__live?.stage === 'error', null, { timeout: 150000 })
  const boot = await st(page)
  assert.equal(boot.stage, 'live', boot.error)
  assert.ok(boot.host, 'Lean host control socket did not become reachable')
  console.log('LIVE', JSON.stringify(boot), 'in', Date.now() - t0, 'ms')
  await page.waitForTimeout(800)
  await shot(page, 'runner-home')
  const icons = await page.locator('.home-app').evaluateAll((els) => els.map((e) => `${e.dataset.name}:${e.dataset.bundle}`))
  console.log('HOME_ICONS', icons.join(', '))
  console.log('GUEST', (await ex(page, `free -m | head -2; ps -eo pid,pcpu,rss,args | sort -k2 -nr | head -8 | cut -c1-110`, 10000)).trim())

  if (process.env.UIKIT_BINARY) await installUIKit(page, process.env.UIKIT_BINARY)

  // 1. UIKit Demo (Xcode UIKit sample, bound over the Batteries slot)
  console.log('CLICK uikit')
  await page.locator('.home-app[data-bundle="com.apple.Batteries"]').click()
  let dt = await waitView(page, 'app', 90000)
  assert.ok(dt >= 0, 'UIKit did not launch')
  console.log('UIKIT_VIEW app in', dt, 'ms', JSON.stringify(await st(page)))
  await waitForUIKitStable(page, 'blue')
  await page.waitForTimeout(600)
  await shot(page, 'runner-uikit')
  const tapStart = Date.now()
  await tapCanvas(page, 0.31, 0.44)
  await waitForUIKitStable(page, 'green')
  console.log('UIKIT_TAP visible in', Date.now() - tapStart, 'ms')
  await shot(page, 'runner-uikit-tap')

  await tapCanvas(page, 0.31, 0.44)
  await waitForUIKitStable(page, 'blue')
  // Exercise the first navigation after an idle gap, when ring pages may move.
  await page.waitForTimeout(800)
  const pushStart = Date.now()
  await tapCanvas(page, 0.69, 0.44)
  await waitForUIKitStable(page, 'second page')
  console.log('UIKIT_PUSH visible in', Date.now() - pushStart, 'ms')
  await page.waitForTimeout(400)
  await shot(page, 'runner-uikit-push')
  await tapCanvas(page, 0.5, 0.36)
  await waitForUIKitStable(page, 'blue')
  await shot(page, 'runner-uikit-back')

  // 2. home -> relaunch (resume) latency
  dt = await clickHome(page)
  console.log('HOME in', dt, 'ms', JSON.stringify(await st(page)))
  await page.waitForTimeout(400)
  await shot(page, 'runner-home2')
  const tr = Date.now()
  await page.locator('.home-app[data-bundle="com.apple.Batteries"]').click()
  dt = await waitView(page, 'app', 60000)
  assert.ok(dt >= 0, 'UIKit did not resume')
  console.log('UIKIT_RESUME app in', dt, 'ms (wall', Date.now() - tr, ')', JSON.stringify(await st(page)))
  await page.waitForTimeout(400)
  await shot(page, 'runner-uikit-resume')

  // 3. SwiftUI Demo (Xcode SwiftUI sample, bound over the Photos slot)
  dt = await clickHome(page)
  console.log('HOME2 in', dt, 'ms')
  await page.waitForTimeout(300)
  const ts = Date.now()
  await page.locator('.home-app[data-bundle="com.apple.mobileslideshow"]').click()
  dt = await waitView(page, 'app', 90000)
  assert.ok(dt >= 0, 'SwiftUI did not launch')
  console.log('SWIFTUI_VIEW app in', dt, 'ms (wall', Date.now() - ts, ')', JSON.stringify(await st(page)))
  await page.waitForFunction(() => {
    const canvas = document.querySelector('#screen')
    const [r, g, b] = canvas.getContext('2d').getImageData(
      Math.floor(.39 * canvas.width), Math.floor(.608 * canvas.height), 1, 1,
    ).data
    return r < 80 && b > g + 50
  }, null, { polling: 100, timeout: 12000 })
  await page.waitForTimeout(600)
  await shot(page, 'runner-swiftui')
  const swiftBeforeTap = await st(page)
  await tapCanvas(page, 0.5, 0.618)
  const tapSMs = await waitDraw(page, swiftBeforeTap.draws)
  assert.ok(tapSMs >= 0, 'SwiftUI did not display a new frame after tap input')
  await page.waitForTimeout(2200)
  const s3 = await st(page)
  console.log('SWIFTUI_TAP frame in', tapSMs, 'ms seq', swiftBeforeTap.seq, '->', s3.seq, 'draws', s3.draws)
  await shot(page, 'runner-swiftui-tap')

  // Open Detail swaps the page without a navigation transition and must paint quickly.
  const detailStart = Date.now()
  let detailVisible = false
  for (let attempt = 1; attempt <= 3 && !detailVisible; attempt++) {
    await tapCanvas(page, 0.5, 0.677)
    try {
      await page.waitForFunction(() => {
        const canvas = document.querySelector('#screen')
        const [r, g, b] = canvas.getContext('2d').getImageData(
          Math.floor(.5 * canvas.width), Math.floor(.56 * canvas.height), 1, 1,
        ).data
        return r > 200 && g > 100 && g < 190 && b < 90
      }, null, { polling: 100, timeout: 2500 })
      detailVisible = true
    } catch {}
  }
  assert.ok(detailVisible, 'SwiftUI Open Detail did not paint')
  console.log('SWIFTUI_DETAIL visible in', Date.now() - detailStart, 'ms')
  await page.waitForTimeout(600)
  await shot(page, 'runner-swiftui-detail')
  let backVisible = false
  for (let attempt = 1; attempt <= 3 && !backVisible; attempt++) {
    await tapCanvas(page, 0.5, 0.677)
    try {
      await page.waitForFunction(() => {
        const canvas = document.querySelector('#screen')
        const [r, g, b] = canvas.getContext('2d').getImageData(
          Math.floor(.39 * canvas.width), Math.floor(.608 * canvas.height), 1, 1,
        ).data
        return r < 80 && b > g + 50
      }, null, { polling: 100, timeout: 2500 })
      backVisible = true
    } catch {}
  }
  assert.ok(backVisible, 'SwiftUI Back did not paint')
  await page.waitForTimeout(600)
  await shot(page, 'runner-swiftui-back')

  // 4. home and final stats
  dt = await clickHome(page)
  console.log('HOME3 in', dt, 'ms', JSON.stringify(await st(page)))
  await page.waitForTimeout(600)
  await shot(page, 'runner-home-final')
  console.log('FINAL', JSON.stringify(await st(page)))
  console.log('GUEST_FINAL', (await ex(page, `free -m | head -2; top -b -n 1 | head -12; ps -eo pid,pcpu,rss,args | awk '$2>3 {print}' | cut -c1-110 | head -10`, 10000)).trim())
  const pageError = await page.evaluate(() => window.__live.error)
  assert.equal(pageError, null)
} catch (e) {
  try {
    const page = browser.contexts()[0]?.pages()?.[0]
    if (page) console.log('PAGE_LOG_TAIL', (await page.locator('#log').textContent()).slice(-1500).replace(/\n/g, ' | '))
  } catch {}
  throw e
} finally {
  await browser.close().catch(() => {})
}
