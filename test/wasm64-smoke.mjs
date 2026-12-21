import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

const runtime=process.env.IOS_TEST_RUNTIME || 'ios-qemu64'
const jit=runtime.endsWith('-jit') || runtime.endsWith('-perf') || runtime.endsWith('-cached') || runtime.endsWith('-diagnostic') || runtime.endsWith('-cache-probe')
const env=jit ? {SIMUWEB_WASM_JIT_THRESHOLD:'64',SIMUWEB_WASM_JIT_CACHE_TRACE:'1'} : {}
let lines=await runGuest('carry.bin',env,'AARCH64 CARRY (PASSED|FAILED)',runtime)
console.log(lines.join('\n'))
assert(lines.some(line=>line.includes('AARCH64 CARRY PASSED')))
lines=await runGuest('memory64.bin',env,'AARCH64 MEMORY64 (PASSED|FAILED)',runtime,null,4096,(runtime.endsWith('-perf')||runtime.endsWith('-cached')||runtime.endsWith('-diagnostic'))?1024:null)
console.log(lines.join('\n'))
assert(lines.some(line=>line.includes('AARCH64 MEMORY64 PASSED')))
if(jit) assert(lines.some(line=>/WASM-JIT compiled=/.test(line)),'High-memory guest did not execute the JIT')
