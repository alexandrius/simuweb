// TinyARM migration-prototype smoke test:
//   - boots the prebuilt TinyARM/Microterm AArch64 Linux pack in a Worker
//   - terminal channel is a real guest PTY (uname/pwd inside Alpine)
//   - /workspace is bridged to workspaces/ReactNativeDemo/ over HTTP 9p
//   - guest edits/moves/removes land on the host tree only for real files
//   - a live full-machine snapshot is saved in OPFS and resumed on reload
//
// Prereqs:
//   node scripts/fetch-tinyarm-pack.mjs alpine-arm64
//   node scripts/live-browser-server.mjs
//   node test/lean-tinyarm.mjs
//
// Env: LIVE_URL (default http://127.0.0.1:5192/tinyarm.html)
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASE_URL = process.env.LIVE_URL || 'http://127.0.0.1:5192/tinyarm.html'
const WORKSPACE = path.join(ROOT, 'workspaces/ReactNativeDemo')
const PACK_MANIFEST = path.join(ROOT, '.simuweb-x86/tinyarm-packs/alpine-arm64/manifest.json')

if (!fs.existsSync(PACK_MANIFEST)) {
  console.error('Missing TinyARM pack. Run: node scripts/fetch-tinyarm-pack.mjs alpine-arm64')
  process.exit(2)
}

const unique = `${process.pid}-${Date.now()}`
const guestFile = `tinyarm-test-${unique}.txt`
const guestMoved = `tinyarm-test-${unique}.moved`
const hostSeed = `.tinyarm-host-seed-${unique}.txt`
const guestPaths = [path.join(WORKSPACE, guestFile), path.join(WORKSPACE, guestMoved)]
const hostSeedPath = path.join(WORKSPACE, hostSeed)
const marker = `TINYARM_MARKER_${unique}`

const browser = await chromium.launch({
  headless: true,
  channel: 'chrome',
  args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist'],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(e.message))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const state = () => page.evaluate(() => ({
  stage: window.__tinyarm?.stage,
  status: window.__tinyarm?.status,
  detail: window.__tinyarm?.detail,
  error: window.__tinyarm?.error,
  term: window.__tinyarm?.terminalConnected,
  boot: window.__tinyarm?.bootMode,
  resumed: window.__tinyarm?.resumedFromSnapshot,
  version: window.__tinyarm?.version,
  snaps: window.__tinyarm?.snapshotsAvailable,
  saved: window.__tinyarm?.snapshotSaved,
}))
const terminalText = () => page.evaluate(() => window.__tinyarm?.getTerminalText?.() || '')
const send = (cmd) => page.evaluate((c) => window.__tinyarm.sendInput(c + '\r'), cmd)

async function waitForLive(timeout = 90000) {
  await page.waitForFunction(() => window.__tinyarm?.stage === 'live' || window.__tinyarm?.stage === 'error', null, { timeout })
  const st = await state()
  assert.equal(st.stage, 'live', `TinyARM failed: ${st.error || st.detail}`)
  assert.equal(st.term, true, 'terminal channel did not connect')
  return st
}

async function waitPrompt(timeout = 20000) {
  await page.waitForFunction(
    () => (window.__tinyarm?.getTerminalText?.() || '').includes('microterm:/workspace'),
    null,
    { timeout },
  )
}

try {
  const t0 = Date.now()
  await page.goto(BASE_URL)
  const cold = await waitForLive()
  assert.equal(cold.boot, 'cold', 'fresh browser context should cold boot')
  assert.equal(cold.resumed, false)
  assert.ok(cold.version, 'pack version missing')
  await waitPrompt()
  console.log('TINYARM_COLD_BOOT_OK', Date.now() - t0, 'ms', JSON.stringify(await state()))

  const bootTerm = await terminalText()
  assert.match(bootTerm, /Alpine Linux v3\.25/i, 'guest terminal did not show Alpine banner')
  assert.match(bootTerm, /Linux 7\.4/i, 'guest terminal did not show Linux kernel banner')
  assert.match(bootTerm, /microterm:\/workspace\$/, 'shell did not start in /workspace')

  // 1. Real keyboard input into the guest PTY.
  await page.locator('#terminal').click({ position: { x: 220, y: 180 } })
  await page.keyboard.type('echo TINYARM_$(uname -m)_$(pwd)', { delay: 18 })
  await page.keyboard.press('Enter')
  await page.waitForFunction(
    () => (window.__tinyarm?.getTerminalText?.() || '').includes('TINYARM_aarch64_/workspace'),
    null,
    { timeout: 15000 },
  )
  console.log('TINYARM_TERMINAL_OK')

  // 2. Host workspace is visible inside the guest, and guest mutations land on
  // the host tree (write/create, mv, read, rm).
  fs.writeFileSync(hostSeedPath, `HOST_SEED_${unique}\n`)
  await send(`cat /workspace/${hostSeed} && echo TINYARM_${unique} > /workspace/${guestFile} && cat /workspace/${guestFile}`)
  await page.waitForFunction(
    (needle) => (window.__tinyarm?.getTerminalText?.() || '').includes(needle),
    `HOST_SEED_${unique}`,
    { timeout: 15000 },
  )
  const hostFile = path.join(WORKSPACE, guestFile)
  const waitHost = async (pred, what, timeout = 10000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (pred()) return
      await sleep(100)
    }
    assert.fail(`timed out waiting for ${what}`)
  }
  await waitHost(
    () => fs.existsSync(hostFile) && fs.readFileSync(hostFile, 'utf8') === `TINYARM_${unique}\n`,
    'guest-created host file with contents',
  )
  assert.equal((fs.statSync(hostFile).mode & 0o777).toString(8), '644')

  await send(`mv /workspace/${guestFile} /workspace/${guestMoved} && echo MOVE_${unique}`)
  await page.waitForFunction(
    (needle) => (window.__tinyarm?.getTerminalText?.() || '').includes(needle),
    `MOVE_${unique}`,
    { timeout: 15000 },
  )
  await waitHost(() => !fs.existsSync(hostFile) && fs.existsSync(path.join(WORKSPACE, guestMoved)), 'guest mv on host workspace')
  await send(`rm /workspace/${guestMoved} && echo RM_${unique}`)
  await page.waitForFunction(
    (needle) => (window.__tinyarm?.getTerminalText?.() || '').includes(needle),
    `RM_${unique}`,
    { timeout: 15000 },
  )
  await waitHost(() => !fs.existsSync(path.join(WORKSPACE, guestMoved)), 'guest rm on host workspace')

  // Guest housekeeping dirs (bin/.npm/.uv/.tinyarm-9p-meta) are virtualized
  // and must not be created in the host repository.
  for (const name of ['bin', '.npm', '.uv', '.tinyarm-9p-meta']) {
    assert.equal(fs.existsSync(path.join(WORKSPACE, name)), false, `guest polluted host workspace with ${name}`)
  }
  console.log('TINYARM_WORKSPACE_BRIDGE_OK')

  // 3. Live snapshot save (OPFS) and warm resume on reload.
  await page.waitForFunction(() => (window.__tinyarm?.snapshotSaved || 0) > 0, null, { timeout: 30000 })
  const beforeSnap = await state()
  await send(`echo ${marker} > /tmp/tinyarm-snapshot-marker; sync; echo SNAP_READY_$((20+22))_${unique}`)
  await page.waitForFunction(
    (needle) => (window.__tinyarm?.getTerminalText?.() || '').includes(needle),
    `SNAP_READY_42_${unique}`,
    { timeout: 15000 },
  )
  await page.locator('#snap-now').click()
  await page.waitForFunction(
    (prev) => (window.__tinyarm?.snapshotSaved || 0) > prev,
    beforeSnap.saved,
    { timeout: 30000 },
  )
  console.log('TINYARM_SNAPSHOT_SAVED_OK')

  const t1 = Date.now()
  await page.reload()
  const warm = await waitForLive()
  assert.equal(warm.boot, 'resumed', 'reload did not resume the OPFS snapshot')
  assert.equal(warm.resumed, true)
  await waitPrompt()
  await send(`cat /tmp/tinyarm-snapshot-marker && echo RESUME_$((20+22))_${unique}`)
  await page.waitForFunction(
    (needle) => (window.__tinyarm?.getTerminalText?.() || '').includes(needle),
    `RESUME_42_${unique}`,
    { timeout: 15000 },
  )
  assert.match(await terminalText(), new RegExp(marker), 'snapshot did not preserve /tmp marker')
  // Workspace 9p bridge still works after resume.
  await send(`cat /workspace/${hostSeed}`)
  await page.waitForFunction(
    (needle) => (window.__tinyarm?.getTerminalText?.() || '').includes(needle),
    `HOST_SEED_${unique}`,
    { timeout: 15000 },
  )
  console.log('TINYARM_SNAPSHOT_RESUME_OK', Date.now() - t1, 'ms', JSON.stringify(await state()))

  assert.deepEqual(pageErrors, [])
} catch (err) {
  const diag = await page.evaluate(() => ({
    state: {
      stage: window.__tinyarm?.stage,
      status: window.__tinyarm?.status,
      detail: window.__tinyarm?.detail,
      error: window.__tinyarm?.error,
      term: window.__tinyarm?.terminalConnected,
      boot: window.__tinyarm?.bootMode,
    },
    term: (window.__tinyarm?.getTerminalText?.() || '').split('\n').slice(-25).join('\n'),
    log: (window.__tinyarm?.text || '').split('\n').slice(-35).join('\n'),
  })).catch(() => null)
  console.error('TINYARM_TEST_FAILED:', err?.message || err)
  if (diag) console.error('DIAG:', JSON.stringify(diag, null, 2))
  throw err
} finally {
  for (const p of [...guestPaths, hostSeedPath]) {
    try { fs.rmSync(p, { force: true }) } catch {}
  }
  await browser.close()
}
