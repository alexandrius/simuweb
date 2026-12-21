import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {runGuest} from './wasm-guest.mjs'

const runtime=process.env.IOS_TEST_RUNTIME || 'ios-qemu64-touch-v12-cached'
const results=[]
for(const [lru,globalCache] of [[false,0],[true,0],[true,0],[false,0],[true,4096]]) {
  const started=performance.now()
  const lines=await runGuest('../../test/generated/hot-cache.bin',{
    SIMUWEB_WASM_JIT:'1',SIMUWEB_WASM_JIT_THRESHOLD:'2',
    SIMUWEB_WASM_JIT_CACHE_LIMIT:'128',SIMUWEB_WASM_JIT_LRU:lru?'1':'0',
  },'LRU_HOT_(PASSED|FAILED)',runtime,null,128,128,'max',null,{cacheStats:true,globalCache})
  assert(lines.some(line=>line.includes('LRU_HOT_PASSED')),lines.join('\n'))
  const counterLine=lines.find(line=>line.startsWith('WASM_JIT_COUNTERS '))
  assert(counterLine,'Runtime must expose the actual cache counters')
  const counters=JSON.parse(counterLine.slice('WASM_JIT_COUNTERS '.length))
  const counter=counters.find(row=>row.created>0)
  assert(counter)
  assert(counter.active<=128)
  assert.equal(counter.created-counter.retired,counter.active)
  const ticks=lines.join('\n').match(/LRU_HOT_TICKS=([a-f0-9]{16})/)
  assert(ticks)
  const result={lru,globalCache,wallMs:performance.now()-started,ticks:BigInt('0x'+ticks[1]).toString(),...counter}
  results.push(result)
  console.log(JSON.stringify(result))
}
const average=flag=>results.filter(r=>r.lru===flag&&!r.globalCache).reduce((sum,r)=>sum+r.created,0)/2
assert(average(true)<average(false)*0.85,'Hot code must survive cold-code cache pressure')
writeFileSync('/private/tmp/simuweb-hot-cache-results.json',JSON.stringify({runtime,results},null,2)+'\n')
console.log('LRU preserves the hot routine, returns the correct checksum and respects the cache budget.')
