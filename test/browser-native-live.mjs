// Playwright smoke test for the browser-native live simulator (public/live.html).
// Restores the warm snapshot in the tab's own worker, waits for the live stage,
// the real SimFramebuffer ring and the first drawn frames, then screenshots the
// canvas and prints the page's diagnostics.
import { chromium } from 'playwright'
import fs from 'node:fs'

const url = process.env.LIVE_URL || 'http://127.0.0.1:5192/live.html'
const channel = process.env.BROWSER_CHANNEL || 'chrome'
const headless = process.env.HEADED !== '1'
const timeoutMs = Number(process.env.LIVE_TIMEOUT_MS || 180000)
const browser = await chromium.launch({
  headless,
  ...(channel && channel !== 'chromium' ? { channel } : {}),
  args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist'],
})
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.on('console', (m) => console.log('console:', m.text()))
  page.on('pageerror', (e) => console.log('pageerror:', e.message))
  page.on('response', (r) => { if (r.status() >= 400) console.log('HTTP', r.status(), r.url()) })
  const t0 = Date.now()
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
  let lastStage = ''
  const deadline = t0 + timeoutMs
  for (;;) {
    const s = await page.evaluate(() => ({
      stage: window.__live?.stage, detail: window.__live?.detail, error: window.__live?.error,
      ring: window.__live?.ring, draws: window.__live?.draws, seq: window.__live?.seq,
      restoreMs: window.__live?.restoreMs, adapter: window.__live?.adapter,
    })).catch(() => null)
    if (s && s.stage !== lastStage) {
      lastStage = s.stage
      console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] stage=${s.stage} detail=${s.detail || ''} error=${s.error || ''}`)
    }
    if (s && (s.stage === 'live' || s.stage === 'error')) {
      if (s.stage === 'error') break
      if (s.ring && s.draws > 0) break
    }
    if (Date.now() > deadline) { console.log('TIMEOUT waiting for live/ring'); break }
    await page.waitForTimeout(500)
  }
  const d = await page.evaluate(() => ({
    stage: window.__live?.stage, detail: window.__live?.detail, error: window.__live?.error,
    ring: window.__live?.ring, draws: window.__live?.draws, seq: window.__live?.seq,
    fps: window.__live?.fps, restoreMs: window.__live?.restoreMs, adapter: window.__live?.adapter,
    memoryBytes: window.__live?.memoryBytes, header: window.__live?.header,
    stats: window.__live?.stats, text: window.__live?.text || '',
  }))
  console.log((d.text || '').slice(-12000))
  fs.mkdirSync('artifacts', { recursive: true })
  fs.writeFileSync('artifacts/browser-native-live.log', d.text || '')
  await page.locator('#screen').screenshot({ path: 'artifacts/browser-native-live.png' }).catch((e) => console.log('screenshot failed:', e.message))
  console.log('LIVE_STATE', JSON.stringify({ ...d, text: undefined, stats: d.stats ? { cpus: d.stats.cpus, uptimeMs: d.stats.uptimeMs, jit: d.stats.jit } : null }))
  if (d.stage === 'live' && d.ring && d.draws > 0) console.log('BROWSER_NATIVE_LIVE_PASS')
  else { console.log('BROWSER_NATIVE_LIVE_FAIL'); process.exitCode = 1 }
} finally {
  await browser.close().catch(() => {})
}
