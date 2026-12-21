import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

const runtime = process.env.IOS_TEST_RUNTIME || 'ios-qemu64-diagnostic'
for (const high of [false, true]) for (const jit of [false, true]) {
  // Cortex-A53 does not advertise 16 KB pages. The generic max CPU is used
  // only by this translator fixture; the iOS machine remains apple-a13-cpu.
  const lines = await runGuest(`../../test/generated/graphics16k-${Number(high)}.bin`, {
    SIMUWEB_WASM_JIT: jit ? '1' : '0', SIMUWEB_WASM_JIT_THRESHOLD: '64',
    SIMUWEB_WASM_JIT_CACHE_TRACE: '1',
  }, 'AARCH64 GRAPHICS16K (PASSED|FAILED)', runtime, null, high ? 4096 : 128,
  /-(?:cached|perf|diagnostic)$/.test(runtime) ? 1024 : null, 'max')
  console.log(`graphics16k high=${high} jit=${jit}\n${lines.join('\n')}`)
  assert(lines.some(line => line.includes('AARCH64 GRAPHICS16K PASSED')))
  if (jit) assert(lines.some(line => /WASM-JIT compiled=/.test(line)), 'Fixture did not use the JIT')
}
