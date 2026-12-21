/**
 * End-to-end smoke test.
 *
 * Boots the production build in a real Chromium, waits for the QEMU guest shell,
 * runs a command inside the emulated AArch64 Linux, and asserts on the output.
 *
 *   npm run build && npm run test:smoke
 *
 * Environment overrides:
 *   SMOKE_BASE_URL  use an already running server instead of spawning `vite preview`
 *   SMOKE_PORT      port for the spawned preview server (default 4173)
 *   SMOKE_TIMEOUT   total budget in ms for the boot phase (default 300000)
 *   SMOKE_HEADFUL   set to 1 to watch the browser
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chromium } from 'playwright'

const PORT = Number(process.env.SMOKE_PORT ?? 4173)
const BASE = process.env.SMOKE_BASE_URL ?? `http://127.0.0.1:${PORT}`
const BOOT_TIMEOUT = Number(process.env.SMOKE_TIMEOUT ?? 300_000)
const HEADFUL = process.env.SMOKE_HEADFUL === '1'

const steps = []
let server = null

function stopServer() {
  if (!server) return
  try {
    // The server is a process group leader (detached), so kill its children too.
    process.kill(-server.pid, 'SIGTERM')
  } catch {
    server.kill('SIGTERM')
  }
  server = null
}

function pass(label, extra = '') {
  steps.push({ ok: true, label, extra })
  console.log(`  ok   ${label}${extra ? ` — ${extra}` : ''}`)
}

function fail(label, extra = '') {
  steps.push({ ok: false, label, extra })
  console.log(`  FAIL ${label}${extra ? ` — ${extra}` : ''}`)
}

async function startPreview() {
  if (process.env.SMOKE_BASE_URL) return
  // Reuse a server that is already listening (common during development).
  try {
    const response = await fetch(BASE, { method: 'HEAD' })
    if (response.ok) {
      console.log(`  ..   using the server already listening on ${BASE}\n`)
      return
    }
  } catch {
    /* nothing listening, start our own */
  }
  if (!existsSync('dist/index.html')) {
    throw new Error('dist/ is missing. Run `npm run build` first (or set SMOKE_BASE_URL).')
  }
  server = spawn(
    'npx',
    ['vite', 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  )
  server.stderr.on('data', (chunk) => {
    const text = String(chunk)
    if (/error|EADDRINUSE/i.test(text)) console.error('[preview]', text.trim())
  })

  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(BASE, { method: 'HEAD' })
      if (response.ok) return
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Preview server did not come up on ${BASE}`)
}

async function waitFor(fn, { timeout, interval = 1000, label }) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  throw new Error(`Timed out after ${Math.round(timeout / 1000)}s waiting for ${label}`)
}

const terminalText = (page) =>
  page.evaluate(() => (document.querySelector('.xterm-rows')?.innerText ?? '').replace(/\n/g, ''))

const main = async () => {
  console.log(`\nSimuWeb smoke test\ntarget: ${BASE}\n`)
  await startPreview()

  const browser = await chromium.launch({ headless: !HEADFUL })
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } })

  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (/favicon|net::ERR_ABORTED 404/i.test(text)) return
    consoleErrors.push(text)
  })

  try {
    const startedAt = Date.now()
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60_000 })

    const isolated = await page.evaluate(
      () => window.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined',
    )
    isolated
      ? pass('page is cross-origin isolated (SharedArrayBuffer available)')
      : fail('page is cross-origin isolated', 'check COOP/COEP headers')

    const pill = await page.locator('.top-pill.is-ok').count()
    pill ? pass('header reports isolation') : fail('header reports isolation')

    // Trace the phase machine while the guest comes up.
    const trace = []
    let lastTrace = ''
    const recordPhase = async () => {
      const state = await page.evaluate(() => {
        const panel = document.querySelector('.session-panel')
        return {
          phase: panel?.getAttribute('data-phase') ?? '?',
          ready: panel?.getAttribute('data-shell-ready') ?? '?',
          detail: panel?.querySelector('.session-detail')?.textContent ?? '',
        }
      })
      const line = `${state.phase} · ${state.detail}`
      if (line !== lastTrace) {
        lastTrace = line
        trace.push(`${((Date.now() - startedAt) / 1000).toFixed(1)}s ${line}`)
      }
      return state.phase === 'running'
    }

    const running = await waitFor(async () => (await recordPhase()) || null, {
      timeout: BOOT_TIMEOUT,
      interval: 500,
      label: 'QEMU to reach running state',
    }).catch(() => null)

    running
      ? pass('guest serial output started', `${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
      : fail('guest serial output started', 'no serial output before the timeout')

    const ready = await waitFor(
      async () => {
        await recordPhase()
        return (await page.locator('.session-panel[data-shell-ready="true"]').count()) > 0
      },
      { timeout: running ? BOOT_TIMEOUT : 20_000, interval: 500, label: 'guest shell prompt' },
    ).catch(() => null)

    ready
      ? pass(
          'guest shell is interactive',
          `${((Date.now() - startedAt) / 1000).toFixed(1)}s after page load`,
        )
      : fail('guest shell is interactive', 'the guest never printed a prompt')

    const bootMs = await page.evaluate(() => {
      const panel = document.querySelector('.session-panel')
      const value = panel?.querySelector('.session-clock-value')?.textContent ?? ''
      return value.trim()
    })
    console.log(`  ..   phase trace:\n${trace.map((line) => `         ${line}`).join('\n')}`)
    console.log(`  ..   clock reports ${bootMs}`)

    const bootLog = await page.locator('.log-list').innerText()
    console.log(`  ..   timeline:\n${bootLog.split('\n').map((row) => `         ${row}`).join('\n')}`)
    bootLog.includes('Shell ready')
      ? pass('boot timeline recorded the shell', `${bootLog.split('\n').length} rows`)
      : fail('boot timeline recorded the shell', bootLog.replace(/\n/g, ' | ').slice(0, 160))

    // Type inside the emulated device.
    await page.locator('.terminal-host .xterm-screen').click()
    await page.waitForTimeout(400)
    await page.keyboard.type('uname -a')
    await page.keyboard.press('Enter')

    const uname = await waitFor(
      async () => {
        const text = await terminalText(page)
        return /Linux \S+ \d+\.\d+\.\d+\S* .*aarch64 GNU\/Linux/.test(text) ? text : null
      },
      { timeout: 60_000, label: 'guest to answer `uname -a`' },
    ).catch(() => null)

    if (uname) {
      const banner = uname.match(/Linux \S+ \d+\.\d+\.\d+\S* .*aarch64 GNU\/Linux/)?.[0] ?? ''
      pass('typed command ran in the guest', banner.trim().slice(0, 140))
    } else {
      fail('typed command ran in the guest', 'no aarch64 GNU/Linux banner seen')
    }

    // Quick command chip (UI -> guest path, not keyboard -> guest).
    const chip = page.locator('.chip', { hasText: 'cat /proc/cpuinfo' })
    const chipDisabled = await chip.isDisabled()
    !chipDisabled ? pass('quick command chip is enabled') : fail('quick command chip is enabled')

    if (!chipDisabled) {
      await chip.click()
      const cpuinfo = await waitFor(
        async () => {
          const text = await terminalText(page)
          return /(BogoMIPS|CPU implementer|Features\s*:)/.test(text) ? text : null
        },
        { timeout: 60_000, label: 'guest to print /proc/cpuinfo' },
      ).catch(() => null)
      cpuinfo
        ? pass('quick command reached the guest', 'cat /proc/cpuinfo')
        : fail('quick command reached the guest', 'no /proc/cpuinfo fields seen')
    }

    // Serial log export: download the full xterm buffer (scrollback included).
    const downloadPromise = page.waitForEvent('download', { timeout: 30_000 })
    await page.locator('button[title="Download serial log"]').click()
    const download = await downloadPromise.catch(() => null)

    if (!download) {
      fail('serial log download', 'no download event')
    } else {
      pass('serial log download', download.suggestedFilename())

      const serial = readFileSync(await download.path(), 'utf8')
      // The guest wraps long lines at the console width, so flatten wrapping.
      const flat = serial.replace(/\n/g, '')
      const checks = [
        [/Linux version 6\.\d/, 'kernel banner'],
        [/mmcblk0/, 'mmc disk'],
        [/aarch64 GNU\/Linux/, 'uname output'],
        [/BogoMIPS|CPU implementer|Features\s*:/, '/proc/cpuinfo output'],
      ]
      const missing = checks.filter(([pattern]) => !pattern.test(flat)).map(([, name]) => name)
      missing.length === 0
        ? pass('serial log holds the boot transcript', `${serial.split('\n').length} lines`)
        : fail('serial log holds the boot transcript', `missing: ${missing.join(', ')}`)
    }

    await page.screenshot({ path: 'test/smoke.png', fullPage: false })
    pass('screenshot written to test/smoke.png')

    // Let late async errors surface before judging them.
    await page.waitForTimeout(1500)

    const fatalPageErrors = pageErrors.filter((text) => !/ResizeObserver loop/i.test(text))
    fatalPageErrors.length === 0
      ? pass('no uncaught page errors')
      : fail('no uncaught page errors', fatalPageErrors.join(' | ').slice(0, 240))

    consoleErrors.length === 0
      ? pass('no console errors')
      : fail('no console errors', consoleErrors.join(' | ').slice(0, 240))
  } finally {
    await browser.close()
    stopServer()
  }

  const failures = steps.filter((step) => !step.ok)
  console.log(
    `\n${steps.length - failures.length}/${steps.length} checks passed` +
      (failures.length ? `\n\nfailed:\n${failures.map((f) => `  - ${f.label}`).join('\n')}\n` : '\n'),
  )
  process.exit(failures.length ? 1 : 0)
}

main().catch((error) => {
  fail('smoke test crashed', error instanceof Error ? error.message : String(error))
  stopServer()
  process.exit(1)
})
