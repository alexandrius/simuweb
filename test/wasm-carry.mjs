// Isolated translator regression; virt is only the test fixture, not the iOS target.
import assert from 'node:assert/strict'
import {runGuest} from './wasm-guest.mjs'

const lines=await runGuest('carry.bin',{
  SIMUWEB_WASM_SELFTEST:'1',
},'AARCH64 CARRY (PASSED|FAILED)',process.env.IOS_TEST_RUNTIME || 'ios-qemu')
console.log(lines.join('\n'))
assert(lines.some(line=>line.includes('AARCH64 CARRY PASSED')))
assert(lines.some(line=>line.includes('WASM-TCI zero-displacement branch passed')))
assert(!lines.some(line=>line.includes('AARCH64 CARRY FAILED')))
