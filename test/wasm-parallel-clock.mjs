import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

const runtime=process.env.IOS_TEST_RUNTIME || 'ios-qemu64-touch-v10-cached'
const parallel=process.env.TEST_CLOCK_SINGLE!=='1'
const lines=await runGuest('../../test/generated/parallel-clock.bin',{
  SIMUWEB_WASM_JIT_THRESHOLD:'64',SIMUWEB_WASM_JIT_CACHE_LIMIT:'60000',
},'PARALLEL CLOCK (PASSED|FAILED)',runtime,null,128,128,'max',null,{smp:6,parallel})
console.log(lines.join('\n'))
const expected=process.env.EXPECT_CLOCK_REGRESSION==='1'?'FAILED':'PASSED'
assert(lines.some(line=>line.includes(`PARALLEL CLOCK ${expected}`)),lines.join('\n'))
