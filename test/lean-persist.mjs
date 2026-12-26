// Persistent guest home/tools smoke test:
//   - GUEST_INIT mounts /persist (host .simuweb-x86/persist) over /home/user,
//     /usr/local, /root/.local and /root/.codex
//   - a CLI installed under ~/.local/bin, /usr/local/bin, or /root/.local/bin
//     survives closing the browser and opening a fresh tab/process
//   - ~/.npmrc points npm's global prefix at ~/.local so `npm install -g ...`
//     persists too
//
//   node test/lean-persist.mjs
//
// Env: LIVE_URL (default http://127.0.0.1:5192/live.html)
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const URL = process.env.LIVE_URL || 'http://127.0.0.1:5192/live.html'
const PERSIST = process.env.SIMUWEB_PERSIST_ROOT || path.join(ROOT, '.simuweb-x86/persist')
const unique = `${process.pid}-${Date.now()}`
const nameHome = `persist-tool-${unique}`
const nameUsrLocal = `persist-usrlocal-${unique}`
const nameRoot = `persist-root-${unique}`
const homeFile = path.join(PERSIST, 'home/user/.local/bin', nameHome)
const usrLocalFile = path.join(PERSIST, 'usr/local/bin', nameUsrLocal)
const rootFile = path.join(PERSIST, 'root/.local/bin', nameRoot)
const markerHome = `PERSIST_HOME_OK_${unique}`
const markerUsrLocal = `PERSIST_USRLOCAL_OK_${unique}`
const markerRoot = `PERSIST_ROOT_OK_${unique}`
const codexMarker = `persist-codex-${unique}.txt`

const browserArgs = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist']

async function openLive() {
  const browser = await chromium.launch({ headless: true, channel: 'chrome', args: browserArgs })
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(URL)
  await page.waitForFunction(() => window.__live?.stage === 'live' || window.__live?.stage === 'error', null, { timeout: 150000 })
  const st = await page.evaluate(() => ({ stage: window.__live.stage, error: window.__live.error, persist: !!window.__live.persistFs }))
  assert.equal(st.stage, 'live', `live runner failed: ${st.error}`)
  assert.equal(st.persist, true, 'persistFs was not created by live.html')
  return { browser, page, errors }
}

const exec = (page, cmd, timeout = 30000) =>
  page.evaluate(([c, t]) => window.__live.exec(c, t), [cmd, timeout])

try {
  // First browser session: create executable "packages" in all persistent bins.
  const first = await openLive()
  let r = await exec(first.page, [
    `set -e`,
    `mkdir -p /home/user/.local/bin`,
    `printf '#!/bin/sh\\necho ${markerHome}\\n' > /home/user/.local/bin/${nameHome}`,
    `chmod 755 /home/user/.local/bin/${nameHome}`,
    `sudo -n sh -c 'mkdir -p /usr/local/bin /root/.local/bin; printf "#!/bin/sh\\necho ${markerUsrLocal}\\n" > /usr/local/bin/${nameUsrLocal}; chmod 755 /usr/local/bin/${nameUsrLocal}; printf "#!/bin/sh\\necho ${markerRoot}\\n" > /root/.local/bin/${nameRoot}; chmod 755 /root/.local/bin/${nameRoot}'`,
    `echo HOME_TOOL=$(command -v ${nameHome})`,
    `echo USR_LOCAL_TOOL=$(command -v ${nameUsrLocal})`,
    `${nameHome}`,
    `${nameUsrLocal}`,
    `sudo -n /root/.local/bin/${nameRoot}`,
    `cat /home/user/.npmrc`,
    `mkdir -p /persist/tmp-persist-${unique} && echo KEEP > /persist/tmp-persist-${unique}/data.txt`,
    `grep -qs " /home/user/.codex ext4 " /proc/mounts && echo CODEX_EXT4_OK`,
    `echo CODEX_STATE_OK > /home/user/.codex/${codexMarker}`,
  ].join('\n'), 45000)
  assert.equal(r.exitCode, 0, r.stderr)
  assert.match(r.stdout, new RegExp(markerHome))
  assert.match(r.stdout, new RegExp(markerUsrLocal))
  assert.match(r.stdout, new RegExp(markerRoot))
  assert.match(r.stdout, /prefix=\/home\/user\/\.local/)
  assert.match(r.stdout, /CODEX_EXT4_OK/, '~/.codex is not mounted on the persistent ext4 image')
  assert.ok(fs.existsSync(path.join(PERSIST, '.state/codex-home.img')), 'persistent ext4 image missing')
  assert.ok(fs.existsSync(homeFile), 'home tool not written to host persist tree')
  assert.ok(fs.existsSync(usrLocalFile), '/usr/local tool not written to host persist tree')
  assert.ok(fs.existsSync(rootFile), '/root/.local tool not written to host persist tree')
  assert.deepEqual(first.errors, [])
  console.log('PERSIST_WRITE_OK')
  await first.browser.close()

  // Second browser process: must see the same tools through the mounted dirs.
  const second = await openLive()
  r = await exec(second.page, [
    `${nameHome}`,
    `${nameUsrLocal}`,
    `sudo -n /root/.local/bin/${nameRoot}`,
    `cat /persist/tmp-persist-${unique}/data.txt`,
    `test -x /home/user/.local/bin/${nameHome} && echo EXEC_OK`,
    `cat /home/user/.npmrc`,
    `cat /home/user/.codex/${codexMarker}`,
  ].join('\n'), 30000)
  assert.equal(r.exitCode, 0, r.stderr)
  assert.match(r.stdout, new RegExp(markerHome))
  assert.match(r.stdout, new RegExp(markerUsrLocal))
  assert.match(r.stdout, new RegExp(markerRoot))
  assert.match(r.stdout, /KEEP/)
  assert.match(r.stdout, /EXEC_OK/)
  assert.match(r.stdout, /prefix=\/home\/user\/\.local/)
  assert.match(r.stdout, /CODEX_STATE_OK/, '~/.codex ext4 state did not survive reopen')
  assert.deepEqual(second.errors, [])
  // Clean up guest-side test files; /persist is host-backed so host files go too.
  await exec(second.page, `rm -f /home/user/.local/bin/${nameHome} /home/user/.codex/${codexMarker}; sudo -n rm -f /usr/local/bin/${nameUsrLocal} /root/.local/bin/${nameRoot}; rm -rf /persist/tmp-persist-${unique}`, 20000)
  await second.browser.close()
  console.log('PERSIST_REOPEN_OK')
} finally {
  for (const p of [homeFile, usrLocalFile, rootFile]) {
    try { fs.rmSync(p, { force: true }) } catch {}
  }
  try { fs.rmSync(path.join(PERSIST, `tmp-persist-${unique}`), { recursive: true, force: true }) } catch {}
}
