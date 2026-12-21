import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

const runtime=process.env.IOS_TEST_RUNTIME || 'ios-qemu64-cached'
for(const high of [false,true]) for(const jit of [false,true]) {
  const lines=await runGuest(high?'floating-high.bin':'floating.bin',{
    SIMUWEB_WASM_JIT:jit?'1':'0',SIMUWEB_WASM_JIT_THRESHOLD:'64',
    SIMUWEB_WASM_JIT_CACHE_TRACE:'1',
  },'AARCH64 FLOATING (PASSED|FAILED)',runtime,null,high?4096:128,
    runtime.endsWith('-cached')||runtime.endsWith('-perf')||runtime.endsWith('-diagnostic')?1024:null)
  console.log(`floating high=${high} jit=${jit}\n${lines.join('\n')}`)
  assert(lines.some(line=>line.includes('AARCH64 FLOATING PASSED')))
  if(jit)assert(lines.some(line=>/WASM-JIT compiled=/.test(line)))
}
