import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {runGuest} from './wasm-guest.mjs'

const results=[]
for(const [runtime,limit,budget] of [
  ['ios-qemu64-cached',15000,null],
  ['ios-qemu64-cached',15000,10000],
  ['ios-qemu64-fast-cached',60000,10000],
  ['ios-qemu64-fast-cached',60000,1000],
]){
  if(budget===null)delete process.env.TEST_WASM_TIERING_BUDGET
  else process.env.TEST_WASM_TIERING_BUDGET=String(budget)
  const begin=Date.now()
  const lines=await runGuest('../../test/generated/code-cache-working-set.bin',{
    SIMUWEB_WASM_JIT_THRESHOLD:'64',SIMUWEB_WASM_JIT_CACHE_LIMIT:String(limit),
    SIMUWEB_WASM_JIT_CACHE_TRACE:'1',
  },'COLD_HELPER_TICKS=[0-9a-f]{16}',runtime,null,128,1024)
  const match=lines.join('\n').match(/COLD_HELPER_TICKS=([0-9a-f]{16})/)
  assert(match,'No benchmark completion')
  const result={runtime,limit,budget,wallMs:Date.now()-begin,ticks:Number(BigInt(`0x${match[1]}`))}
  results.push(result);console.log(JSON.stringify(result))
}
writeFileSync('artifacts/ios26-browser/performance-2026-11-09/tiering-benchmark.json',JSON.stringify(results,null,2)+'\n')
