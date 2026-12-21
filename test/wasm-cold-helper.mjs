import {runGuest} from './wasm-guest.mjs'

const results=[]
for(const threshold of [1500,64]) {
  const lines=await runGuest('cold-helper.bin',{SIMUWEB_WASM_JIT_THRESHOLD:String(threshold)},'COLD_HELPER_TICKS=[0-9a-f]{16}')
  const match=lines.join('\n').match(/COLD_HELPER_TICKS=([0-9a-f]{16})/)
  const ticks=Number(BigInt(`0x${match[1]}`))
  results.push(ticks)
  console.log(JSON.stringify({threshold,ticks}))
}
console.log(`Earlier JIT compilation speedup: ${(results[0]/results[1]).toFixed(2)}x`)
