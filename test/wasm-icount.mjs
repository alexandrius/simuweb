import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

const values=[]
for(const threshold of [1500,64]) {
  const lines=await runGuest('cold-helper.bin',{
    SIMUWEB_WASM_JIT_THRESHOLD:String(threshold),
  },'COLD_HELPER_TICKS=[0-9a-f]{16}',process.env.IOS_TEST_RUNTIME || 'ios-qemu',7)
  const ticks=lines.join('\n').match(/COLD_HELPER_TICKS=([0-9a-f]{16})/)[1]
  assert(BigInt(`0x${ticks}`)>0n,'The instruction clock did not advance')
  values.push(ticks)
  console.log(JSON.stringify({threshold,icount:7,ticks}))
}
assert.equal(values[0],values[1],'Guest instruction time changed between interpreted and JIT execution')
console.log('Instruction-clock accounting agrees across TCI and JIT.')
