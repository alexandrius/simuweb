import assert from 'node:assert/strict'
import { runGuest } from './wasm-guest.mjs'

const runtime = process.env.IOS_TEST_RUNTIME || 'ios-qemu64-touch-v17-cached'
const counterPrefix = 'WASM_JIT_COUNTERS '
const profilePrefix = 'WASM_JIT_PROFILE '
const profile = process.env.IOS_JIT_PROFILE === '1'
for (const budget of [128, 4096]) {
  const retiredByDivisor = new Map()
  // Repeat in reverse order to reduce the effect of host load drifting over time.
  for (const divisor of [2, 8, 16, 32, 32, 16, 8, 2]) {
    const started = performance.now()
    const lines = await runGuest('../../test/generated/hot-cache-large.bin', {
      SIMUWEB_WASM_JIT: '1',
      SIMUWEB_WASM_JIT_THRESHOLD: '2',
      SIMUWEB_WASM_JIT_CACHE_LIMIT: String(budget),
      SIMUWEB_WASM_JIT_LRU: '1',
      SIMUWEB_WASM_JIT_EVICT_DIVISOR: String(divisor),
      ...(profile ? { SIMUWEB_WASM_JIT_PROFILE: '1' } : {}),
    }, 'LRU_HOT_(PASSED|FAILED)', runtime, null, 128, 128, 'max', null, { cacheStats: true })
    assert(lines.includes('LRU_HOT_PASSED'), lines.join('\n'))
    const counterLine = lines.find(line => line.startsWith(counterPrefix))
    assert(counterLine, 'Runtime must report cache counters')
    const row = JSON.parse(counterLine.slice(counterPrefix.length)).find(worker => worker.created > 0)
    assert(row && row.active <= budget && row.retired > 0, 'Fixture must exercise eviction within the cache budget')
    assert.equal(row.created - row.retired, row.active)
    assert.equal(row.retired % Math.max(1, Math.floor(budget / divisor)), 0)
    retiredByDivisor.set(divisor, row.retired)
    const ticks = lines.join('\n').match(/LRU_HOT_TICKS=([a-f0-9]{16})/)
    assert(ticks, 'Fixture must report its guest timer delta')
    const profileLine = lines.findLast(line => line.startsWith(profilePrefix))
    const timing = profileLine && JSON.parse(profileLine.slice(profilePrefix.length))
    if (profile) {
      assert(timing && timing.core === row.core, 'The worker must report its JIT timings')
      assert.equal(timing.blocks, Math.floor(row.created / 4096) * 4096)
      assert(timing.moduleMs > 0 && timing.instanceMs > 0 && timing.installMs > 0)
      assert.equal(timing.cacheHits + timing.cacheMisses, timing.blocks)
    } else {
      assert.equal(timing, undefined)
    }
    console.log(JSON.stringify({
      budget, divisor, guestTicks: BigInt(`0x${ticks[1]}`).toString(),
      wallMs: Math.round(performance.now() - started), ...row, ...(profile ? { timing } : {}),
    }))
  }
  assert.notEqual(retiredByDivisor.get(2), retiredByDivisor.get(16), 'Smaller eviction batches must change the number of retired entries')
}
