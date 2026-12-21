import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

const started=Date.now()
const lines=await runGuest('jit-cache.bin',{
  SIMUWEB_WASM_JIT_THRESHOLD:'64',
  SIMUWEB_WASM_JIT_CACHE_LIMIT:'64',
  SIMUWEB_WASM_JIT_CACHE_TRACE:'1',
},'COLD_HELPER_TICKS=[0-9a-f]{16}',process.env.IOS_TEST_RUNTIME||'ios-qemu64-cache-probe')
const compilations=lines.flatMap(line=>{
  const match=line.match(/WASM-JIT compiled=(\d+) active=(\d+) evicted=(\d+)/)
  return match?[match.slice(1).map(Number)]:[]
})
const reports=lines.flatMap(line=>{
  const match=line.match(/WASM_MODULE_CACHE calls=(\d+) hits=(\d+) misses=(\d+) entries=(\d+)/)
  return match?[match.slice(1).map(Number)]:[]
})
assert(compilations.at(-1)?.[0]>15000,'Fixture did not wrap the QEMU metadata ring')
assert(compilations.every(([,active])=>active<=64),'Live instances exceeded their separate budget')
assert(reports.length,'No compiled-module cache statistics reached the browser')
assert(reports.at(-1)[1]>5000,'Retired TCG code did not reuse compiled modules')
console.log(JSON.stringify({wallMs:Date.now()-started,instances:compilations.at(-1),compiledModuleCache:reports.at(-1)}))
