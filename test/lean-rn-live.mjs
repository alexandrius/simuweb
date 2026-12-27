// Workspace landing page smoke test:
//   default page = in-browser Linux guest terminal on the left + simulator on the right
//   prebuilt React Native app boots from a live browser-built RN bundle synced into /work
//   a shell command inside the guest edits /workspace/App.tsx (as a coding harness
//   would), the app reloads live and the rendered screen changes.
//
//   node test/lean-rn-live.mjs
//
// Env: LIVE_URL (default http://127.0.0.1:5192/live.html)
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const URL = process.env.LIVE_URL || 'http://127.0.0.1:5192/live.html'
const APP_TSX = path.join(ROOT, 'workspaces/ReactNativeDemo/App.tsx')
const original = fs.readFileSync(APP_TSX, 'utf8')
const browser = await chromium.launch({ headless: true, channel: 'chrome', args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(e.message))
const samplePixel = (fx, fy) => page.evaluate(([fx, fy]) => {
  const c = document.getElementById('screen')
  const g = c.getContext('2d')
  const x = Math.max(0, Math.min(c.width - 1, Math.round(c.width * fx)))
  const y = Math.max(0, Math.min(c.height - 1, Math.round(c.height * fy)))
  const d = g.getImageData(x, y, 1, 1).data
  return [d[0], d[1], d[2]]
}, [fx, fy])
const st = () => page.evaluate(() => {
  const l = window.__live
  return {
    stage: l.stage, view: l.view, frontBundle: l.frontBundle, frontPid: l.frontPid,
    draws: l.draws, seq: l.seq, rn: { ...l.rn, timer: undefined }, error: l.error,
    m2wError: l.m2w?.error, term: l.terminalConnected,
  }
})
const typeCmd = async (cmd) => {
  await page.locator('#terminal').click({ position: { x: 260, y: 200 } })
  await page.keyboard.type(cmd, { delay: 2 })
  await page.keyboard.press('Enter')
}
const near = (a, b, tol = 24) => a && b && a.every((v, i) => Math.abs(v - b[i]) <= tol)

try {
  await page.goto(URL)
  await page.waitForFunction(() => window.__live?.stage === 'live' || window.__live?.stage === 'error', null, { timeout: 150000 })
  await page.waitForFunction(() => window.__live?.stage === 'live' && window.__live?.workspaceMode === true, null, { timeout: 10000 })
  await page.waitForFunction(() => window.__live?.terminalConnected === true, null, { timeout: 15000 })
  await page.waitForTimeout(600)

  // 1. Split workspace layout: terminal left of the simulator stage.
  const boxes = await page.evaluate(() => ({
    term: document.getElementById('terminal-panel').getBoundingClientRect().toJSON(),
    stage: document.getElementById('stage').getBoundingClientRect().toJSON(),
    cls: document.body.className,
  }))
  assert.ok(boxes.term.width > 300 && boxes.stage.width > 400, 'workspace split missing: ' + JSON.stringify(boxes))
  assert.ok(boxes.term.right <= boxes.stage.left + 2, 'terminal is not left of the simulator stage')
  assert.ok(boxes.cls.includes('workspace-mode'), 'workspace mode class missing')
  console.log('WORKSPACE_LAYOUT_OK', Math.round(boxes.term.width), Math.round(boxes.stage.width))

  // Logs panel opens and can be closed from inside the panel.
  await page.locator('#panel-toggle').click()
  assert.equal(await page.evaluate(() => document.body.classList.contains('logs-open')), true, 'logs panel did not open')
  await page.locator('#panel-close').click()
  assert.equal(await page.evaluate(() => document.body.classList.contains('logs-open')), false, 'logs panel did not close')
  console.log('LOGS_PANEL_OK')

  // 2. Terminal is the in-browser Linux guest shell in /workspace (not the host shell).
  const termMeta = await page.evaluate(() => ({
    kind: window.__live.terminalKind,
    subtitle: document.getElementById('term-subtitle').textContent,
  }))
  assert.equal(termMeta.kind, 'guest-linux', 'workspace terminal is not the guest Linux shell')
  assert.match(termMeta.subtitle, /Linux guest shell/i, 'terminal subtitle does not describe the guest shell: ' + termMeta.subtitle)
  await typeCmd('echo GUEST_TERM_$(id -un)_$(pwd); uname -s')
  await page.waitForFunction(() => {
    const t = window.__live.getTerminalText?.() || ''
    return t.includes('GUEST_TERM_user_/workspace') && /\bLinux\b/.test(t)
  }, null, { timeout: 15000 })
  console.log('GUEST_TERMINAL_OK', JSON.stringify(termMeta))

  // 2b. New shell opens a separate terminal tab/session; existing shells stay alive.
  const firstTab = await page.evaluate(() => window.__live.getTerminalTabs?.()[0])
  assert.ok(firstTab?.pid > 0, 'initial terminal tab missing pid: ' + JSON.stringify(firstTab))
  await page.locator('#term-reconnect').click()
  await page.waitForFunction((oldPid) => {
    const tabs = window.__live.getTerminalTabs?.() || []
    return tabs.length === 2 && tabs[1].active && tabs[1].connected && tabs[1].pid && tabs[1].pid !== oldPid
  }, firstTab.pid, { timeout: 20000 })
  const newTabText = await page.evaluate(() => window.__live.getTerminalText?.() || '')
  assert.ok(!newTabText.includes('GUEST_TERM_user_/workspace'), 'new shell reused old terminal buffer')
  await typeCmd('echo SECOND_SHELL_$$')
  await page.waitForFunction(() => /SECOND_SHELL_\d+/.test(window.__live.getTerminalText?.() || ''), null, { timeout: 15000 })
  await page.locator('.term-tab[data-term-id="term-1"]').click()
  await page.waitForFunction(() => window.__live?.activeTerminalId === 'term-1', null, { timeout: 5000 })
  assert.equal(await page.evaluate(() => window.__live.guestTermPid), firstTab.pid, 'switching tabs changed Shell 1 pid')
  await typeCmd('echo FIRST_SHELL_$$')
  await page.waitForFunction(() => /FIRST_SHELL_\d+/.test(window.__live.getTerminalText?.() || ''), null, { timeout: 15000 })
  assert.equal(await page.evaluate(() => window.__live.getTerminalTabs().length), 2, 'terminal tab count changed')
  console.log('TERMINAL_TABS_OK')

  // 3. Page load stays on the home screen; tapping RN Live deploys/launches the
  //    prebuilt RN app from the browser-built bundle.
  await page.waitForFunction(() => window.__live?.stage === 'live' && window.__live?.view === 'home', null, { timeout: 10000 })
  assert.equal(await page.evaluate(() => !!document.querySelector('.home-app[data-bundle="com.apple.mobilesafari"]')), false, 'RN app auto-launched on page load')
  await page.locator('.home-app[data-deploy-builtin="ReactNativeDemo.app"]').click()
  await page.waitForFunction(() => window.__live?.view === 'app' && window.__live?.frontBundle === 'com.apple.mobilesafari', null, { timeout: 180000 })
  const boot = await st()
  assert.ok(boot.frontPid > 0, 'RN app has no pid')
  await page.waitForFunction((prev) => (window.__live?.draws ?? 0) > prev, boot.draws, { timeout: 20000 })
  const before = await st()
  assert.ok(before.draws > boot.draws, 'RN app did not paint frames')
  assert.ok(before.rn.version, 'RN version missing')
  let bgBefore = await samplePixel(0.5, 0.08)
  const paintDeadline = Date.now() + 15000
  while (!near(bgBefore, [7, 17, 31], 24) && Date.now() < paintDeadline) {
    await page.waitForTimeout(250)
    bgBefore = await samplePixel(0.5, 0.08)
  }
  assert.ok(near(bgBefore, [7, 17, 31], 24), 'RN root background did not paint: ' + JSON.stringify(bgBefore))
  assert.equal(await page.evaluate(() => window.__live.bundlerInBrowser), true, 'browser packager did not start')
  assert.equal(await page.evaluate(() => window.__live.metroInGuest), false, 'guest Metro should not be running')
  console.log('RN_APP_LAUNCHED', JSON.stringify({ pid: boot.frontPid, draws: before.draws, rn: before.rn.status, bg: bgBefore }))

  // Keyboard focus follows the click: the workspace terminal starts focused,
  // clicking the simulator moves focus to the canvas so keys go to the app.
  const cbox = await page.locator('#screen').boundingBox()
  await page.mouse.click(cbox.x + cbox.width * 0.5, cbox.y + cbox.height * 0.9)
  await page.waitForTimeout(150)
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'screen', 'clicking the simulator did not focus its canvas')
  console.log('SIM_FOCUS_OK')

  // 4. Simulate a harness editing /workspace/App.tsx from the in-guest terminal.
  const marker = 'LIVE_RELOAD_' + Date.now()
  await typeCmd(`perl -pi -e 's/React Native/${marker}/; s/#07111f/#3a0a5a/' App.tsx`)
  await page.waitForFunction(() => window.__live?.rn?.reloads >= 1, null, { timeout: 120000 })
  const reloaded = await st()
  assert.ok(reloaded.rn.reloads >= 1, 'RN live reload did not trigger')
  assert.ok(fs.readFileSync(APP_TSX, 'utf8').includes(marker), 'terminal edit did not change App.tsx')
  let bgReloaded = bgBefore
  const t0 = Date.now()
  while (Date.now() - t0 < 25000) {
    await page.waitForTimeout(500)
    const px = await samplePixel(0.5, 0.08)
    if (near(px, [58, 10, 90], 28)) { bgReloaded = px; break }
  }
  assert.ok(near(bgReloaded, [58, 10, 90], 28), 'simulator did not repaint with new background: ' + bgReloaded)
  const appLog = await page.evaluate(async () => {
    const r = await window.__live.exec("tr -d '\\000' < /work/apperr.log | grep -a RN_LIVE_RELOAD | tail -3", 10000)
    return (r.stdout || '') + (r.stderr || '')
  }).catch(() => '')
  assert.ok(appLog.includes('RN_LIVE_RELOAD'), 'native reload watcher did not log a reload: ' + appLog)
  console.log('RN_LIVE_RELOAD_OK', JSON.stringify({ version: reloaded.rn.version, reloads: reloaded.rn.reloads, bg: bgReloaded }))

  // 5. ScrollView regression: iOS 26 UIScrollView edge-effect backdrop layers
  //    freeze simulator frames unless RnFixes strips them.
  const scrollApp = `import React from 'react';\nimport { ScrollView, Text, View, StyleSheet } from 'react-native';\nfunction App() { return (<View style={styles.root}><ScrollView contentContainerStyle={styles.content}><View style={styles.box}><Text style={styles.text}>SCROLLVIEW_OK</Text></View></ScrollView></View>); }\nconst styles = StyleSheet.create({ root: { flex: 1, backgroundColor: '#ff0000' }, content: { padding: 12 }, box: { height: 200, backgroundColor: '#aa0000' }, text: { color: '#fff', fontSize: 20 } });\nexport default App;\n`
  fs.writeFileSync(APP_TSX, scrollApp)
  await page.waitForFunction((prev) => (window.__live?.rn?.reloads ?? 0) > prev, reloaded.rn.reloads, { timeout: 60000 })
  let scrollPx = await samplePixel(0.5, 0.5)
  const scrollDeadline = Date.now() + 25000
  while (!near(scrollPx, [255, 0, 0], 12) && Date.now() < scrollDeadline) {
    await page.waitForTimeout(500)
    scrollPx = await samplePixel(0.5, 0.5)
  }
  assert.ok(near(scrollPx, [255, 0, 0], 12), 'ScrollView app did not render: ' + JSON.stringify(scrollPx))
  assert.deepEqual(pageErrors, [])
  console.log('SCROLLVIEW_OK')
} catch (e) {
  const tail = await page.evaluate(() => ({ log: window.__live?.text?.split('\n').slice(-40).join('\n'), term: window.__live?.getTerminalText?.().split('\n').slice(-15).join('\n'), rn: window.__live?.rn })).catch(() => null)
  console.error('RN_TEST_FAILED:', e?.message || e)
  if (tail) console.error('STATE:\n' + JSON.stringify(tail, null, 2))
  throw e
} finally {
  fs.writeFileSync(APP_TSX, original)
  await browser.close()
}
