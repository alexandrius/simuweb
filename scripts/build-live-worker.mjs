#!/usr/bin/env node
// Builds public/unkernel/live-worker.js from the inline browser worker embedded
// in public/unkernel/web.mjs. The live path needs three small worker-side
// additions that the stock inline worker does not expose:
//
//   1. HTTP disk specs may carry `snapshotState` (the identity/gen/stamp a
//      snapshot was saved with) so a browser can restore a snapshot made on
//      Node/Deno from HTTP Range-served disk images. CowDisk keeps its own
//      state once the guest writes.
//   2. Snapshot restore can stream its chunk records straight from an HTTP
//      Range source into the kernel's WebAssembly.Memory, instead of first
//      materialising a second 4 GiB SharedArrayBuffer in the page.
//   3. The "started" message carries the guest RAM SharedArrayBuffer
//      (kernel.memory.buffer) so the page can read the real SimFramebuffer
//      ring directly out of guest RAM and draw it without any copy channel.
//
// Run: node scripts/build-live-worker.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB = path.join(ROOT, 'public/unkernel/web.mjs')
const OUT = path.join(ROOT, 'public/unkernel/live-worker.js')

function extractInlineWorker(s) {
  const marker = s.indexOf('/*unkernel-worker:web*/')
  if (marker < 0) throw new Error('inline worker marker not found')
  if (s[marker - 1] !== '"') throw new Error('expected string literal before marker')
  const out = []
  let p = marker
  while (p < s.length) {
    const c = s[p]
    if (c === '\\') {
      const n = s[p + 1]
      if (n === 'n') out.push('\n')
      else if (n === 't') out.push('\t')
      else if (n === 'r') out.push('\r')
      else if (n === '"') out.push('"')
      else if (n === "'") out.push("'")
      else if (n === '\\') out.push('\\')
      else if (n === '`') out.push('`')
      else if (n === '$') out.push('$')
      else if (n === 'u') {
        out.push(String.fromCharCode(parseInt(s.slice(p + 2, p + 6), 16)))
        p += 6
        continue
      } else if (n === 'x') {
        out.push(String.fromCharCode(parseInt(s.slice(p + 2, p + 4), 16)))
        p += 4
        continue
      } else if (n === '\n') {
        // line continuation
      } else out.push(n)
      p += 2
      continue
    }
    if (c === '"') break
    out.push(c)
    p++
  }
  return out.join('')
}

function replaceOnce(s, oldText, newText, label) {
  const i = s.indexOf(oldText)
  if (i < 0) throw new Error('patch target not found: ' + label)
  if (s.indexOf(oldText, i + 1) >= 0) throw new Error('patch target not unique: ' + label)
  return s.slice(0, i) + newText + s.slice(i + oldText.length)
}

let code = extractInlineWorker(fs.readFileSync(WEB, 'utf8'))

// 1. receivedSnapshot: allow a restore without an in-memory snapshot buffer
//    (streaming chunkSource).
code = replaceOnce(
  code,
  'function Xl(e){let{usedChunks:t,...n}=e,r=e.memory,i=r.byteLength===0&&r.buffer.byteLength>0?new Uint8Array(r.buffer):r;return t instanceof Uint8Array&&Hl.set(i,t),i===r&&t===void 0?e:{...n,memory:i}}',
  'function Xl(e){let{usedChunks:t,...n}=e,r=e.memory;if(!r)return e;let i=r.byteLength===0&&r.buffer.byteLength>0?new Uint8Array(r.buffer):r;return t instanceof Uint8Array&&Hl.set(i,t),i===r&&t===void 0?e:{...n,memory:i}}',
  'receivedSnapshot optional memory',
)

// 2. webDevices.disks.http: honour spec.snapshotState for snapshot validation.
code = replaceOnce(
  code,
  'const Ld=Pt(Nt,{disks:{async http(e,t){let n={chunkSize:e.chunkSize,prefetch:e.prefetch,log:t.log};return e.readOnly?new v(await _.open(e.url,{...n,strict:!0})):new m(await _.open(e.url,n),{store:e.persist&&typeof indexedDB<`u`?new wd(e.persist,{log:t.log}):null,log:t.log,onError:e=>t.onDiskError(t.index,e)}).open({onMismatch:`clear`})},async data(e,t){',
  'const Ld=Pt(Nt,{disks:{async http(e,t){let n={chunkSize:e.chunkSize,maxRequest:e.maxRequest,readAhead:e.readAhead,prefetch:e.prefetch,log:t.log};let d=e.readOnly?new v(await _.open(e.url,{...n,strict:!0})):await new m(await _.open(e.url,n),{store:e.persist&&typeof indexedDB<`u`?new wd(e.persist,{log:t.log}):null,log:t.log,onError:e=>t.onDiskError(t.index,e)}).open({onMismatch:`clear`});if(e.snapshotState){let s={...e.snapshotState},o=d.snapshotState?.bind(d);d.snapshotState=()=>d.gen===void 0||d.gen===0&&(!d.mem||d.mem.size===0)?{...s}:o?o():{...s}}return d},async data(e,t){',
  'http disk snapshotState override',
)

// 3. Kernel.boot: restore memory size from memoryBytes when no memory buffer,
//    and await the streaming restore when chunkSource is present.
code = replaceOnce(
  code,
  'let r=n?n.memory.byteLength/1048576:this.opts.memoryMiB??2048',
  'let r=n?(n.memory?.byteLength??n.memoryBytes)/1048576:this.opts.memoryMiB??2048',
  'boot memoryMiB',
)
code = replaceOnce(
  code,
  'n?(this.memory=e.newMemory(n.memory.byteLength/65536,this.memory64,this.sharedMemory),this.onStage(`memory`,{mib:r,requestedMiB:r,failures:[],memory64:this.memory64})):this.memory=this.allocateMemory(r,a?.length??0)',
  'n?(this.memory=e.newMemory((n.memory?.byteLength??n.memoryBytes)/65536,this.memory64,this.sharedMemory),this.onStage(`memory`,{mib:r,requestedMiB:r,failures:[],memory64:this.memory64})):this.memory=this.allocateMemory(r,a?.length??0)',
  'boot memory allocation',
)
code = replaceOnce(
  code,
  'if(this.retFromFork=WebAssembly.promising(d.ret_from_fork),n&&this.loadSnapshot(n),this.opts.profile)',
  'if(this.retFromFork=WebAssembly.promising(d.ret_from_fork),n&&(n.chunkSource?await this.loadSnapshotStream(n):this.loadSnapshot(n)),this.opts.profile)',
  'boot loadSnapshot await',
)

const loadSnapshotStream =
  'async loadSnapshotStream(e){' +
  'if(e.version!==1)throw Error("snapshot: unsupported version "+e.version);' +
  'if(!this.exports?.kw_resume)throw Error("snapshot: this kernel cannot resume one (no kw_resume)");' +
  'if(e.fingerprint!==this.fingerprint)throw Error(\'snapshot: saved by another kernel build ("\'+e.fingerprint+\'", this one is "\'+this.fingerprint+\'")\');' +
  'let s=e.chunkSource,u=this.u8(),n=e.chunks??s.chunks,o=s.offset,c=65540,r=65536,B=512,end=this.exports._end,endN=end instanceof WebAssembly.Global?Number(end.value):0;' +
  'if(endN>0)u.fill(0,0,endN);' +
  'let next=0,total=Math.ceil(n/B),par=Math.min(8,total),doneB=0;' +
  'globalThis.postMessage({t:"log",msg:"[live-worker] restore chunks start n="+n+" offset="+o+" parallel="+par+" batches="+total+" end="+endN});' +
  'let run=async()=>{for(;;){let i=next++;if(i>=total)return;let a=i*B,b=Math.min(n,(i+1)*B),lo=o+a*c,hi=o+b*c-1;' +
  'let res=await fetch(s.url,{headers:{range:"bytes="+lo+"-"+hi},cache:"no-store"});' +
  'if(res.status!==206)throw Error("snapshot chunks: HTTP "+res.status);' +
  'let buf=new Uint8Array(await res.arrayBuffer());' +
  'let exp=(b-a)*c;if(buf.length!==exp)throw Error("snapshot chunks: short read "+buf.length+" of "+exp);' +
  'let dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);' +
  'for(let p=0;p<exp;p+=c){let idx=dv.getUint32(p,true),dst=idx*r;if(dst+r>u.byteLength)throw Error("snapshot chunk "+idx+" out of range");u.set(buf.subarray(p+4,p+c),dst)}' +
  'doneB++;if(doneB%16===0||doneB===total)globalThis.postMessage({t:"log",msg:"[live-worker] restore chunks "+doneB+"/"+total+" ("+Math.round(doneB*B/n*100)+"%)"})}};' +
  'await Promise.all(Array.from({length:par},()=>run()));' +
  'let n2=!!this.consoleSize&&this.consoleSize!==e.consoleSize;' +
  'this.dv().setUint32(this.irqAddr,n2?2:0,true);' +
  'this.consoleSize||(this.consoleSize=e.consoleSize);' +
  'this.wasi.monoOffset=e.monotonicMs-performance.now();' +
  'this.restoreDevices(e.devices??{})}'
code = replaceOnce(
  code,
  'this.restoreDevices(e.devices??{})}devicesPresent(){',
  'this.restoreDevices(e.devices??{})}' + loadSnapshotStream + 'devicesPresent(){',
  'Kernel.loadSnapshotStream',
)

// 4. Post the guest RAM SharedArrayBuffer with "started".
code = replaceOnce(
  code,
  'o({t:`started`,cmdline:i.cmdline,memoryMiB:i.memoryMiB,memory64:i.memory64,stats:u(),disks:ne(),skipped:i.skippedDisks,distro:i.distro})',
  'o({t:`started`,cmdline:i.cmdline,memoryMiB:i.memoryMiB,memory64:i.memory64,memory:i.kernel.memory.buffer,stats:u(),disks:ne(),skipped:i.skippedDisks,distro:i.distro})',
  'started message memory SAB',
)

fs.writeFileSync(OUT, '/* generated by scripts/build-live-worker.mjs from public/unkernel/web.mjs; do not edit */\n' + code)
console.log('wrote', path.relative(ROOT, OUT), code.length, 'bytes')
