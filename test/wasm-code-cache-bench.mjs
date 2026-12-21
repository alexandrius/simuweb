import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync} from 'node:fs'
import {runGuest} from './wasm-guest.mjs'

// More hot blocks than the verified profile's 15,000 live-instance budget.
// Each case starts a fresh browser; module reuse is confined to that guest.
const out = 'artifacts/ios26-browser/performance-2026-11-09'
mkdirSync(out, {recursive:true})
const results = []
for (const [name, runtime, limit] of [
  ['baseline-15000', 'ios-qemu64-cached', 15000],
  ['candidate-15000', 'ios-qemu64-fast-cached', 15000],
  ['candidate-60000', 'ios-qemu64-fast-cached', 60000],
]) {
  const start = Date.now()
  const lines = await runGuest('../../test/generated/code-cache-working-set.bin', {
    SIMUWEB_WASM_JIT_THRESHOLD:'64',
    SIMUWEB_WASM_JIT_CACHE_LIMIT:String(limit),
    SIMUWEB_WASM_JIT_CACHE_TRACE:'1',
  }, 'COLD_HELPER_TICKS=[0-9a-f]{16}', runtime, null, 128, 1024)
  writeFileSync(`${out}/code-cache-${name}.log`, lines.join('\n') + '\n')
  const counters = lines.flatMap(line => {
    const m = line.match(/WASM-JIT compiled=(\d+) active=(\d+) evicted=(\d+)/)
    return m ? [m.slice(1).map(Number)] : []
  })
  const ticks = lines.join('\n').match(/COLD_HELPER_TICKS=([0-9a-f]{16})/)
  assert(ticks && counters.length, 'Missing benchmark output')
  assert(counters.at(-1)[0] > 20000, 'Working set did not exercise code-cache pressure')
  assert(counters.every(([,active]) => active <= limit), 'Live instances exceeded their budget')
  const [compiled, active, evicted] = counters.at(-1)
  const result = {name, runtime, limit, wallMs:Date.now()-start,
    ticks:Number(BigInt(`0x${ticks[1]}`)), compiled, active, evicted}
  results.push(result)
  console.log(JSON.stringify(result))
}
writeFileSync(`${out}/code-cache-benchmark.json`, JSON.stringify(results, null, 2) + '\n')
console.log(`Measured workload speedup: ${(results[0].ticks/results[2].ticks).toFixed(2)}x`)
