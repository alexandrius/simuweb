import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { runGuest } from './wasm-guest.mjs'

const results=[]
const runtime=process.env.IOS_TEST_RUNTIME || 'ios-qemu64-touch-v10-cached'
for(const parallel of [false,true]) {
  const start=performance.now()
  const lines=await runGuest('../../test/generated/parallel-cpu.bin',{
    SIMUWEB_WASM_JIT_THRESHOLD:'64',SIMUWEB_WASM_JIT_CACHE_LIMIT:'60000',
  },'PARALLEL SIX CPU (PASSED|FAILED)',runtime,null,128,128,'max',null,{smp:6,parallel})
  assert(lines.some(line=>line.includes('PARALLEL SIX CPU PASSED')),lines.join('\n'))
  assert(!lines.some(line=>/falling back to single|MTTCG is not supported/i.test(line)),lines.join('\n'))
  const result={parallel,wallMs:performance.now()-start}
  results.push(result);console.log(JSON.stringify(result))
}
writeFileSync(process.env.PARALLEL_BENCH_OUTPUT || '/private/tmp/simuweb-parallel-benchmark.json',JSON.stringify({runtime,results},null,2)+'\n')
