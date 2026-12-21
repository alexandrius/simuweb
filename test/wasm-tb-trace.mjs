import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

// Both paths must expose real guest entries, including cold interpreted code.
const runtime=process.env.IOS_TEST_RUNTIME || 'ios-qemu64-diagnostic'
for(const jit of [false,true]) {
  const lines=await runGuest('floating.bin',{
    SIMUWEB_WASM_JIT:jit?'1':'0',SIMUWEB_WASM_JIT_THRESHOLD:'64',
    SIMUWEB_WASM_JIT_CACHE_TRACE:'1',
  },'AARCH64 FLOATING (PASSED|FAILED)',runtime,null,128,1024,'cortex-a53',
    ['0x40080000','0x40090000'])
  assert(lines.some(line=>line.includes('AARCH64 FLOATING PASSED')))
  const report=JSON.parse(lines.find(line=>line.startsWith('WASM_TB_TRACE ')).slice(14))
  assert(report.count>10 && report.count<=report.capacity)
  assert.equal(report.records[0].pc,'0x40080000')
  assert.equal(new Set(report.records.map(record=>record.pc)).size,report.count)
  assert(report.records.every(record=>BigInt(record.pc)>=0x40080000n&&BigInt(record.pc)<0x40090000n))
  assert(report.records.every(record=>record.regs.length===32&&BigInt(record.env)>0n))
  assert(report.records.some(record=>record.regs.some(value=>BigInt(value)>0xffffffffn)))
  if(jit)assert(lines.some(line=>/WASM-JIT compiled=/.test(line)))
  console.log(`TB trace jit=${jit} entries=${report.count}: guest floating-point results and 64-bit registers passed`)
}
