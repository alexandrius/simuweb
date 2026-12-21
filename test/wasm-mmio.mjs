import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'
const icount=process.env.IOS_TEST_ICOUNT===undefined?null:Number(process.env.IOS_TEST_ICOUNT)
const env={SIMUWEB_WASM_JIT_THRESHOLD:'64'}
if(process.env.IOS_TEST_INTERPRETER==='1')env.SIMUWEB_WASM_JIT='0'
const lines=await runGuest('mmio.bin',env,'AARCH64 MMIO (PASSED|FAILED)',process.env.IOS_TEST_RUNTIME || 'ios-qemu',icount)
console.log(lines.join('\n'))
assert(lines.some(line=>line.includes('AARCH64 MMIO PASSED')))
assert(!lines.some(line=>line.includes('AARCH64 MMIO FAILED')))
console.log(JSON.stringify({icount,interpreter:env.SIMUWEB_WASM_JIT==='0'}))
