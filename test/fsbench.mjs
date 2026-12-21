import { chromium } from 'playwright'
const base = process.env.BASE
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
await page.goto(base + '/index.html')
const out = await page.evaluate(async () => {
  const path = encodeURIComponent('/System/Library/Caches/com.apple.dyld/dyld_sim_shared_cache_arm64')
  const one = async (off) => {
    const t = performance.now()
    const r = await fetch(`/fs/read?root=runtime&path=${path}&offset=${off}&length=1048576`)
    const b = await r.arrayBuffer()
    return { ms: performance.now() - t, bytes: b.byteLength }
  }
  const seq = []
  for (let i = 0; i < 20; i++) seq.push(await one(i * 1048576))
  const t0 = performance.now()
  await Promise.all(Array.from({ length: 32 }, (_, i) => one(20 * 1048576 + i * 1048576)))
  const parMs = performance.now() - t0
  return {
    seqAvgMs: seq.reduce((a, b) => a + b.ms, 0) / seq.length,
    seqMBs: (seq.reduce((a, b) => a + b.bytes, 0) / 1048576) / (seq.reduce((a, b) => a + b.ms, 0) / 1000),
    parMBs: 32 / (parMs / 1000),
  }
})
console.log(JSON.stringify(out))
await browser.close()
