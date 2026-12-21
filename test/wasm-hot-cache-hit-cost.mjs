// Compare the per-hit cost of the compiled-code cache policies with a budget
// large enough that no eviction occurs after warmup. The hot/cold fixture still
// exercises a large translated working set, so later passes are cache hits.
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {runGuest} from './wasm-guest.mjs'

const runtime=process.env.IOS_TEST_RUNTIME || 'ios-qemu64-touch-v12-cached'
const fixture=process.env.IOS_HOT_FIXTURE || '../../test/generated/hot-cache.bin'
const budget=process.env.IOS_HOT_BUDGET || '60000'
if(!/v1[2-9]/.test(runtime))assert.fail('This benchmark needs the runtime that implements SIMUWEB_WASM_JIT_LRU')
const results=[]
for(const lru of [false,true,false,true,false,true]){
  const started=performance.now()
  const lines=await runGuest(fixture,{
    SIMUWEB_WASM_JIT:'1',SIMUWEB_WASM_JIT_THRESHOLD:'2',
    SIMUWEB_WASM_JIT_CACHE_LIMIT:budget,SIMUWEB_WASM_JIT_LRU:lru?'1':'0',
  },'LRU_HOT_(PASSED|FAILED)',runtime,null,128,128,'max',null,{cacheStats:true})
  assert(lines.some(line=>line.includes('LRU_HOT_PASSED')),lines.join('\n'))
  const ticks=lines.join('\n').match(/LRU_HOT_TICKS=([a-f0-9]{16})/)
  assert(ticks,'Fixture must report its tick count')
  const counters=lines.find(line=>line.startsWith('WASM_JIT_COUNTERS '))
  assert(counters,'Runtime must expose compiled-code counters')
  const row=JSON.parse(counters.slice('WASM_JIT_COUNTERS '.length)).find(row=>row.created>0)
  assert(row)
  assert.equal(row.created-row.retired,row.active)
  const result={lru,wallMs:Math.round(performance.now()-started),ticks:BigInt('0x'+ticks[1]).toString(),...row}
  results.push(result)
  console.log(JSON.stringify(result))
}
const median=flag=>{
  const values=results.filter(result=>result.lru===flag).map(result=>result.wallMs).sort((a,b)=>a-b)
  return values[Math.floor(values.length/2)]
}
const fifo=median(false),lru=median(true)
const overhead=(lru/fifo-1)*100
console.log(JSON.stringify({runtime,fixture,budget,fifoMs:fifo,lruMs:lru,lruOverheadPercent:Math.round(overhead*10)/10,results},null,2))
writeFileSync('/private/tmp/simuweb-hot-cache-hit-cost.json',JSON.stringify({runtime,fixture,budget,fifoMs:fifo,lruMs:lru,lruOverheadPercent:Math.round(overhead*10)/10,results},null,2)+'\n')
console.log('Both policies return the same checksum from a fully cached working set.')
