import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

// Test common translation/helpers on virt. Full iOS still uses t8030/A13.
// max exposes LSE pair atomics to this small, firmware-free fixture.
const runtime = process.env.IOS_TEST_RUNTIME || 'ios-qemu64-jit'
const jit = runtime.endsWith('-jit') || runtime.endsWith('-perf') || runtime.endsWith('-cached') || runtime.endsWith('-diagnostic') || runtime.endsWith('-cache-probe')
for (const useJit of jit ? [false, true] : [false]) {
  for (const high of [false, true]) {
    const lines = await runGuest(high ? 'atomic-high.bin' : 'atomic.bin', {
      SIMUWEB_WASM_JIT: useJit ? '1' : '0',
      SIMUWEB_WASM_JIT_THRESHOLD: '64',
      SIMUWEB_WASM_JIT_CACHE_TRACE: '1',
    }, 'AARCH64 ATOMIC SIMD (PASSED|FAILED)', runtime, null, high ? 4096 : 128,
    (runtime.endsWith('-perf') || runtime.endsWith('-cached') || runtime.endsWith('-diagnostic')) ? 1024 : null, 'max')
    console.log(`atomic high=${high} jit=${useJit}\n${lines.join('\n')}`)
    assert(lines.some(line => line.includes('AARCH64 ATOMIC SIMD PASSED')))
    if (useJit) assert(lines.some(line => /WASM-JIT compiled=/.test(line)))
  }
}
