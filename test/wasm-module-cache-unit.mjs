import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../public/ios/wasm-module-cache.js',import.meta.url),'utf8').replace(/\nsimuwebInstallModuleCache\(globalThis\)\s*$/,'');
const install=Function(source+'\nreturn simuwebInstallModuleCache')();
const Original=WebAssembly.Module,scope=()=>({WebAssembly:{Module:Original},console});
const a=new Uint8Array(readFileSync(new URL('../public/ios-qemu/module-cache-7.wasm',import.meta.url))),b=new Uint8Array(readFileSync(new URL('../public/ios-qemu/module-cache-9.wasm',import.meta.url)));
const memory=value=>{const m=new WebAssembly.Memory({initial:1,maximum:1,shared:true});new DataView(m.buffer).setBigUint64(0,value,true);return m};
const run=(module,m)=>new WebAssembly.Instance(module,{env:{buffer:m}}).exports.start(3n);
const target=scope(),control=install(target),first=new target.WebAssembly.Module(a),again=new target.WebAssembly.Module(a.slice());
assert.equal(first,again);assert.equal(run(first,memory(1n)),11n);assert.equal(run(first,memory(2n)),12n);
const padded=new Uint8Array(a.length+3);padded.set(a,3);assert.equal(new target.WebAssembly.Module(padded.subarray(3)),first);
const copied=scope(),copiedControl=install(copied),missBytes=a.slice(),missModule=new copied.WebAssembly.Module(missBytes);missBytes.set(b);assert.equal(new copied.WebAssembly.Module(a),missModule);assert.equal(run(missModule,memory(1n)),11n);assert.equal(copiedControl.stats().hits,1);
const mutable=a.slice();assert.equal(new target.WebAssembly.Module(mutable),first);mutable.set(b);const changed=new target.WebAssembly.Module(mutable);
assert.notEqual(changed,first);assert.equal(run(changed,memory(1n)),13n);assert.equal(run(first,memory(1n)),11n);
class Derived extends target.WebAssembly.Module{};assert(new Derived(a) instanceof Derived);
const invalid=a.slice();invalid[0]=9;assert.throws(()=>new target.WebAssembly.Module(invalid),WebAssembly.CompileError);
assert.notEqual(new target.WebAssembly.Module(a,{}),new target.WebAssembly.Module(a,{}));
const collisions=scope(),collisionControl=install(collisions),imul=Math.imul;
try{Math.imul=()=>0;const c1=new collisions.WebAssembly.Module(a),c2=new collisions.WebAssembly.Module(b);assert.notEqual(c1,c2);assert.equal(new collisions.WebAssembly.Module(a),c1);assert.equal(new collisions.WebAssembly.Module(b),c2);assert.equal(run(c1,memory(1n)),11n);assert.equal(run(c2,memory(1n)),13n)}finally{Math.imul=imul}
const bounded=scope(),boundedControl=install(bounded,{maxEntries:1,maxBytes:100000});const old=new bounded.WebAssembly.Module(a);new bounded.WebAssembly.Module(b);assert.notEqual(new bounded.WebAssembly.Module(a),old);assert.equal(boundedControl.stats().entries,1);assert(boundedControl.stats().evictions>=2);
control.restore();assert.equal(target.WebAssembly.Module,Original);assert.equal(control.stats().entries,0);assert.notEqual(new target.WebAssembly.Module(a),first);

const variants = Array.from({ length: 256 }, (_, value) => {
  const bytes = new Uint8Array(a.length + 4)
  bytes.set(a)
  bytes.set([0, 2, 0, value], a.length)
  return bytes
})
const samples = [null, 0, 1].map(core => {
  const reports = []
  const worker = { ...scope(), console: { log: line => reports.push(JSON.parse(line.slice('WASM_JIT_OVERLAP '.length))) } }
  const sampler = install(worker)
  if (core !== null) sampler.enableOverlap(core)
  for (const bytes of variants) new worker.WebAssembly.Module(bytes)
  sampler.flushOverlap()
  for (const bytes of variants) new worker.WebAssembly.Module(bytes)
  sampler.flushOverlap()
  assert.equal(sampler.stats().misses, variants.length)
  assert.equal(sampler.stats().hits, variants.length)
  return reports
})
assert.deepEqual(samples[0], [])
assert.equal(samples[1].length, 1)
assert.equal(samples[2].length, 1)
assert.equal(samples[1][0].core, 0)
assert.equal(samples[2][0].core, 1)
const fingerprints = samples[1][0].fingerprints
assert(fingerprints.length > 0 && fingerprints.length < variants.length)
assert.equal(new Set(fingerprints).size, fingerprints.length)
assert.deepEqual(samples[2][0].fingerprints, fingerprints)

const ports = []
class TestPort {
  constructor(name) { this.name = name; ports.push(this) }
  postMessage(data) {
    for (const receiver of ports) {
      if (receiver !== this && !receiver.closed && receiver.name === this.name) {
        receiver.onmessage?.({ data: structuredClone(data) })
      }
    }
  }
  close() { this.closed = true }
}
const producer = scope(), consumer = scope(), unrelated = scope()
const producerCache = install(producer), consumerCache = install(consumer), unrelatedCache = install(unrelated)
producerCache.enablePeerSharing(new TestPort('fixture'))
consumerCache.enablePeerSharing(new TestPort('fixture'))
unrelatedCache.enablePeerSharing(new TestPort('other-fixture'))
for (const bytes of variants) new producer.WebAssembly.Module(bytes)
producerCache.flushPeerModules()
const sent = producerCache.peerStats().sent
assert(sent > 0 && sent < variants.length)
assert.equal(consumerCache.peerStats().entries, sent)
assert.equal(unrelatedCache.peerStats().received, 0)
for (const bytes of variants) {
  const module = new consumer.WebAssembly.Module(bytes)
  assert.equal(run(module, memory(2n)), 12n)
}
assert.equal(consumerCache.peerStats().hits, sent)
assert.equal(consumerCache.stats().misses, variants.length - sent)
assert.equal(consumerCache.peerStats().entries, 0)
consumerCache.clear()
assert.equal(consumerCache.stats().entries, 0)
consumerCache.restore()
assert.equal(consumerCache.peerStats(), null)
assert(ports[1].closed)
const collisionSource = scope(), collisionSink = scope()
const collisionSourceCache = install(collisionSource), collisionSinkCache = install(collisionSink)
collisionSourceCache.enablePeerSharing(new TestPort('peer-collision'))
collisionSinkCache.enablePeerSharing(new TestPort('peer-collision'))
try {
  Math.imul = () => 0
  new collisionSource.WebAssembly.Module(a)
  collisionSourceCache.flushPeerModules()
  assert.equal(run(new collisionSink.WebAssembly.Module(b), memory(1n)), 13n)
  assert.equal(collisionSinkCache.peerStats().hits, 0)
  assert.equal(run(new collisionSink.WebAssembly.Module(a), memory(1n)), 11n)
  assert.equal(collisionSinkCache.peerStats().hits, 1)
} finally { Math.imul = imul }
console.log(JSON.stringify({passed:true,changedBytes:true,distinctMemoryImports:true,hashCollision:true,subclass:true,invalidModule:true,compileOptionsBypass:true,bounded:boundedControl.stats(),collisions:collisionControl.stats(),restored:true,overlapSampled:fingerprints.length,peerHits:sent}));
