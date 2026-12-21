import assert from 'node:assert/strict'
import { runGuest } from './wasm-guest.mjs'

const runtime=process.env.IOS_TEST_RUNTIME || 'ios-qemu64-touch-v9-cached'
for(const [jit,native] of [[false,true],[false,false],[true,true]]) {
  const env={SIMUWEB_WASM_JIT:jit?'1':'0',SIMUWEB_WASM_NATIVE_HELPERS:native?'1':'0',
    SIMUWEB_WASM_JIT_THRESHOLD:'1',SIMUWEB_WASM_JIT_CACHE_TRACE:'1'}
  let lines
  try {
    lines=await runGuest('../../test/generated/parallel-casp.bin',env,
      'PARALLEL CASP (PASSED|FAILED)',runtime,null,128,128,'max',null,{smp:2,parallel:true})
  } catch(error) {
    if(process.env.EXPECT_TCI_SPILL_FAILURE==='1') {
      assert.match(String(error),/get_phys_addr|Aborted/)
      console.log('Reproduced the old interpreter argument-spill failure in parallel CASP.')
      process.exit(0)
    }
    throw error
  }
  assert.notEqual(process.env.EXPECT_TCI_SPILL_FAILURE,'1','Expected the old spill failure')
  assert(lines.some(line=>line.includes('PARALLEL CASP PASSED')),lines.join('\n'))
  if(jit)assert(lines.some(line=>/WASM-JIT compiled=/.test(line)))
  console.log(`Parallel 128-bit CASP passed: jit=${jit}, nativeHelpers=${native}`)
}
