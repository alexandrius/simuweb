import assert from 'node:assert/strict'
import {mkdirSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {resolve,join} from 'node:path'
import {runGuest} from './wasm-guest.mjs'

const runtime=process.env.IOS_TEST_RUNTIME||'ios-qemu64-touch-v16-cached'
const missing=process.env.EXPECT_MISSING_FENCE==='1'
const output=resolve('/private/tmp/simuweb-barrier-'+runtime)
mkdirSync(output,{recursive:true})
if(!missing){
  const interpreter=execFileSync(resolve('port/emsdk64/upstream/bin/llvm-objdump'),[
    '-d','--no-show-raw-insn','--disassemble-symbols=tcg_qemu_tb_exec_tci',
    resolve('public',runtime,'qemu-system-aarch64.wasm'),
  ],{encoding:'utf8',maxBuffer:4*1024*1024})
  writeFileSync(join(output,'interpreter.dis'),interpreter)
  assert(interpreter.includes('atomic.fence'),'Final interpreter lost its memory fence during linking/optimization')
}
for(const jit of missing||process.env.TEST_BARRIER_JIT_ONLY==='1'?[true]:[false,true]){
  const lines=await runGuest('../../test/generated/parallel-barrier.bin',{
    SIMUWEB_WASM_JIT:jit?'1':'0',SIMUWEB_WASM_JIT_THRESHOLD:'1',
    SIMUWEB_WASM_JIT_CACHE_LIMIT:'60000',SIMUWEB_WASM_JIT_CACHE_TRACE:'1',
  },'PARALLEL BARRIER (PASSED|FAILED)',runtime,null,128,128,'max',null,{smp:3,parallel:true,captureModules:jit})
  const forbidden=lines.find(line=>line.startsWith('BARRIER_FORBIDDEN='))
  assert(forbidden,'Guest did not report ordering results')
  if(missing)assert(BigInt(forbidden.split('=')[1])>0n,'Old runtime did not reproduce the ordering failure')
  if(!missing)assert(lines.some(line=>line==='PARALLEL BARRIER PASSED'),lines.filter(l=>!l.startsWith('WASM_COMPILED_MODULE ')).join('\n'))
  let fences=0,modules=0
  for(const line of lines){
    if(!line.startsWith('WASM_COMPILED_MODULE '))continue
    const file=join(output,`module-${modules++}.wasm`)
    writeFileSync(file,Buffer.from(line.slice('WASM_COMPILED_MODULE '.length),'base64'))
    const disassembly=execFileSync(resolve('port/emsdk64/upstream/bin/llvm-objdump'),['-d',file],{encoding:'utf8'})
    writeFileSync(file+'.dis',disassembly)
    fences+=(disassembly.match(/\batomic\.fence\b/g)||[]).length
  }
  if(jit){
    assert(lines.some(line=>line.startsWith('WASM-JIT compiled=')),'Guest did not use compiled code')
    assert(modules>0,'No generated translation modules were captured')
    missing?assert.equal(fences,0,'Old runtime unexpectedly emitted fences'):assert(fences>0,'DMB was not compiled to a memory fence')
  }
  const summary={runtime,jit,forbidden,modules,fences,expectedMissing:missing}
  console.log(JSON.stringify(summary))
  writeFileSync(join(output,`result-${jit?'jit':'tci'}.json`),JSON.stringify(summary,null,2)+'\n')
}
