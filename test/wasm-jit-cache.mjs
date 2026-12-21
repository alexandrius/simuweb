import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

const limit=64
const lines=await runGuest('jit-cache.bin',{
  SIMUWEB_WASM_JIT_THRESHOLD:'64',
  SIMUWEB_WASM_JIT_CACHE_LIMIT:String(limit),
  SIMUWEB_WASM_JIT_CACHE_TRACE:'1',
},'COLD_HELPER_TICKS=[0-9a-f]{16}',process.env.IOS_TEST_RUNTIME || 'ios-qemu')
const samples=lines.flatMap(line=>{
  const match=line.match(/WASM-JIT compiled=(\d+) active=(\d+) evicted=(\d+)/)
  return match?[match.slice(1).map(Number)]:[]
})
assert(samples.length>4,'Compilation must continue through repeated evictions')
assert(samples.every(([,active])=>active<=limit),'Live table entries exceed the cache budget')
assert(samples.at(-1)[0]>15000,'The fixture must wrap the cache metadata ring')
assert(samples.at(-1)[2]>15000,'The fixture did not repeatedly revisit retired blocks')
console.log(JSON.stringify({compiled:samples.at(-1)[0],active:samples.at(-1)[1],evicted:samples.at(-1)[2],limit}))
console.log('WASM JIT compiles beyond its cache budget without finalization callbacks.')
