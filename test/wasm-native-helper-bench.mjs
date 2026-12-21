import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {runGuest} from './wasm-guest.mjs'

const results=[]
for(const [name,runtime,jit,native] of [
  ['baseline-tci','ios-qemu64-cached',false,false],
  ['candidate-generic-tci','ios-qemu64-fast-cached',false,false],
  ['candidate-native-tci','ios-qemu64-fast-cached',false,true],
  ['candidate-native-jit','ios-qemu64-fast-cached',true,true],
]){
  const begin=Date.now()
  const lines=await runGuest('native-helper-bench.bin',{
    SIMUWEB_WASM_JIT:jit?'1':'0',SIMUWEB_WASM_NATIVE_HELPERS:native?'1':'0',
    SIMUWEB_WASM_JIT_THRESHOLD:'64',SIMUWEB_WASM_JIT_CACHE_TRACE:'1',
  },'COLD_HELPER_TICKS=[0-9a-f]{16}',runtime,null,128,1024)
  const match=lines.join('\n').match(/COLD_HELPER_TICKS=([0-9a-f]{16})/)
  assert(match,'No benchmark completion')
  if(jit)assert(lines.some(l=>/WASM-JIT compiled=/.test(l)))
  const result={name,runtime,jit,native,wallMs:Date.now()-begin,ticks:Number(BigInt(`0x${match[1]}`))}
  results.push(result);console.log(JSON.stringify(result))
}
writeFileSync('artifacts/ios26-browser/performance-2026-11-09/native-helper-benchmark.json',JSON.stringify(results,null,2)+'\n')
