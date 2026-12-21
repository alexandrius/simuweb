import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'

const root=resolve('.'),output=mkdtempSync(join(tmpdir(),'simuweb-toolchain-fence-'))
const missing=process.env.EXPECT_MISSING_FENCE==='1'
const env={...process.env,EM_CONFIG:join(root,'port/emsdk64/.emscripten'),
  EM_BINARYEN_ROOT:process.env.EM_BINARYEN_ROOT||join(root,'port/wasm64-binaryen')}
execFileSync(join(root,'port/wasm64-build/bin/emcc'),[
  'test/fixtures/wasm-fence.c','-O2','--no-entry','--profiling-funcs',
  '-sASYNCIFY=1','-sEXPORTED_FUNCTIONS=_fence,_store_fence_load,_async_store_fence_load',
  '-sMODULARIZE=1','-sEXPORT_ES6=1','-sENVIRONMENT=worker',
  '-o',join(output,'probe.mjs'),
],{env,stdio:'inherit'})
for(const name of ['fence','store_fence_load','async_store_fence_load']){
  const dis=execFileSync(join(root,'port/emsdk64/upstream/bin/llvm-objdump'),[
    '-d','--no-show-raw-insn','--disassemble-symbols='+name,join(output,'probe.wasm'),
  ],{encoding:'utf8'})
  writeFileSync(join(output,name+'.dis'),dis)
  const count=(dis.match(/\batomic\.fence\b/g)||[]).length
  assert.equal(count,missing?0:1,`${name}: final optimized fence count`)
  console.log(JSON.stringify({name,fences:count,expectedMissing:missing,output}))
}
