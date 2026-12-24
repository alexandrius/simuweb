// Browser-native deploy + GPU animation smoke test:
//   GPU Demo tile -> deploy built-in AnimationDemo.app -> cold launch -> animated
//   m2w frames -> Pause/Resume button -> Deploy App local folder (Playground.app)
//   into the next free slot -> launch -> home icon added.
//
//   node test/lean-animation-deploy.mjs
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
const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(e.message))
const st = () => page.evaluate(() => {
  const l = window.__live
  return {
    stage: l.stage, view: l.view, frontBundle: l.frontBundle, draws: l.draws, seq: l.seq, fps: l.fps,
    m2wBatches: l.m2w?.batches, error: l.error, m2wError: l.m2w?.error,
    report: l.m2w?.g?.report?.(), drops: l.m2w?.g?.drops?.(),
  }
})
const tapCanvas = async (x, y) => {
  const box = await page.locator('#screen').boundingBox()
  await page.mouse.move(box.x + box.width * x, box.y + box.height * y)
  await page.mouse.down()
  await page.waitForTimeout(70)
  await page.mouse.up()
}
const appLog = () => page.evaluate(async () => {
  const r = await window.__live.exec("tr -d '\\000' < /work/apperr.log | grep -a 'ANIM_DEMO' | tail -8", 10000)
  return (r.stdout || '') + (r.stderr || '')
})
const waitAppLog = async (re, timeout = 10000) => {
  const t0 = Date.now()
  for (;;) {
    const text = await appLog()
    if (re.test(text)) return text
    if (Date.now() - t0 > timeout) throw new Error('app log did not match ' + re + ': ' + text.slice(-400))
    await page.waitForTimeout(300)
  }
}

try {
  await page.goto(URL)
  await page.waitForFunction(() => window.__live?.stage === 'live' || window.__live?.stage === 'error', null, { timeout: 150000 })
  const boot = await st()
  assert.equal(boot.stage, 'live', 'page did not reach live stage')
  assert.equal(boot.error, null)
  assert.equal(boot.m2wError, null)

  // 1. Deploy built-in GPU animation demo through its home tile.
  const t0 = Date.now()
  await page.locator('.home-app[data-deploy-builtin="AnimationDemo.app"]').click()
  await page.waitForFunction(() => window.__live?.view === 'app', null, { timeout: 60000 })
  const front = await st()
  assert.equal(front.frontBundle, 'com.apple.mobilesafari')
  console.log('GPU_DEMO_FRONT', Date.now() - t0, 'ms')

  // Wait for the first animated frames (cold launch + pipeline compile).
  let animating = null
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(1000)
    const s = await st()
    if (s.draws > front.draws + 2) { animating = s; break }
  }
  assert.ok(animating, 'GPU animation demo never displayed animated frames')
  const a1 = await st()
  await page.waitForTimeout(2000)
  const a2 = await st()
  assert.ok(a2.draws > a1.draws, 'animation frames did not advance')
  assert.ok(a2.m2wBatches > a1.m2wBatches, 'm2w batches did not advance during animation')
  console.log('ANIMATING draws', a1.draws, '->', a2.draws, 'm2w', a1.m2wBatches, '->', a2.m2wBatches, 'fps', a2.fps)
  const fpsVisible = await page.locator('#fps-counter').evaluate((el) => ({ hidden: el.classList.contains('hidden'), value: Number(el.querySelector('#fps-value').textContent) }))
  assert.equal(fpsVisible.hidden, false, 'FPS counter is hidden while an app is shown')
  assert.ok(fpsVisible.value > 0, 'FPS counter did not show a nonzero rate')

  // 2. Pause freezes the animation and m2w work; Resume restarts both.
  await tapCanvas(0.5, 0.88)
  await waitAppLog(/ANIM_DEMO paused/)
  // Transient frames (the Pause button title update, queued CA commits) can
  // still land briefly; wait until both ring draws and m2w batches go quiet.
  {
    const t0 = Date.now()
    let lastDraws = -1, lastM2w = -1, lastChange = Date.now()
    for (;;) {
      const s = await st()
      if (s.draws !== lastDraws || s.m2wBatches !== lastM2w) {
        lastDraws = s.draws
        lastM2w = s.m2wBatches
        lastChange = Date.now()
      } else if (Date.now() - lastChange >= 2200) break
      if (Date.now() - t0 > 15000) assert.fail('frames/m2w batches never stopped after Pause')
      await page.waitForTimeout(250)
    }
  }
  const p1 = await st()
  await page.waitForTimeout(1500)
  const p2 = await st()
  assert.equal(p2.draws, p1.draws, 'frames advanced while paused')
  assert.equal(p2.m2wBatches, p1.m2wBatches, 'm2w batches advanced while paused')
  await page.waitForFunction(() => document.getElementById('fps-value')?.textContent === '0.0', null, { timeout: 8000 })
  const fpsPaused = await page.locator('#fps-value').textContent()
  assert.equal(fpsPaused, '0.0', 'FPS counter did not drop to zero while paused')
  console.log('PAUSED frames stopped at', p2.draws, 'fps badge', fpsPaused)
  await tapCanvas(0.5, 0.88)
  await waitAppLog(/ANIM_DEMO resumed/)
  const r1 = await st()
  await page.waitForFunction((d) => window.__live.draws > d, r1.draws, { timeout: 10000 })
  const r2 = await st()
  assert.ok(r2.draws > r1.draws, 'frames did not resume after Resume')
  await page.waitForTimeout(1500)
  const r3 = await st()
  assert.ok(r3.draws > r2.draws + 2, 'animation stopped again after Resume')
  console.log('RESUMED draws', r1.draws, '->', r2.draws, '->', r3.draws)

  // 2b. Switching to another app and back must keep the GPU demo animating.
  await page.locator('#home-indicator').click()
  await page.waitForFunction(() => window.__live?.view === 'home', null, { timeout: 5000 })
  await page.locator('.home-app', { hasText: 'SwiftUI Demo' }).first().click()
  await page.waitForFunction(() => window.__live?.view === 'app' && window.__live?.frontBundle === 'com.apple.mobileslideshow', null, { timeout: 60000 })
  await page.locator('#home-indicator').click()
  await page.waitForFunction(() => window.__live?.view === 'home', null, { timeout: 5000 })
  await page.locator('.home-app', { hasText: 'GPU Demo' }).first().click()
  await page.waitForFunction(() => window.__live?.view === 'app' && window.__live?.frontBundle === 'com.apple.mobilesafari', null, { timeout: 60000 })
  const w1 = await st()
  await page.waitForTimeout(2500)
  const w2 = await st()
  assert.ok(w2.draws > w1.draws, 'frames did not advance after returning to GPU Demo')
  assert.ok(w2.m2wBatches > w1.m2wBatches, 'm2w batches did not advance after returning to GPU Demo')
  console.log('SWITCH_BACK draws', w1.draws, '->', w2.draws, 'm2w', w1.m2wBatches, '->', w2.m2wBatches)

  // 3. Deploy a local .app folder through the Deploy App file input.
  await page.locator('#home-indicator').click()
  await page.waitForFunction(() => window.__live?.view === 'home', null, { timeout: 5000 })
  await page.locator('#deploy-input').setInputFiles(PLAYGROUND)
  const t1 = Date.now()
  await page.waitForFunction(() => window.__live?.view === 'app', null, { timeout: 60000 })
  const local = await st()
  assert.equal(local.frontBundle, 'com.apple.Preferences', 'local app did not deploy into the next free slot')
  console.log('LOCAL_DEPLOY_FRONT', Date.now() - t1, 'ms', local.frontBundle)
  await page.locator('#home-indicator').click()
  await page.waitForTimeout(400)
  const icons = await page.evaluate(() => [...document.querySelectorAll('.home-app')].map((b) => b.dataset.name))
  assert.ok(icons.includes('GPU Demo') && icons.includes('Playground'), 'home icons missing after deploys: ' + icons.join(', '))
  console.log('HOME_ICONS', icons.join(', '))

  const final = await st()
  assert.equal(final.error, null)
  assert.equal(final.m2wError, null)
  assert.equal(final.report?.match(/"droppedDraws":0/)?.[0], '"droppedDraws":0', 'dropped draws: ' + final.report)
  assert.equal(final.report?.match(/"droppedBatches":0/)?.[0], '"droppedBatches":0', 'dropped batches: ' + final.report)
  assert.deepEqual(final.drops?.byKind, {})
  assert.deepEqual(pageErrors, [])
  console.log('DEPLOY_ANIMATION_OK')
} finally {
  await browser.close()
}
