import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {chromium} from 'playwright'

const browser=await chromium.launch({headless:true})
try {
  const page=await browser.newPage()
  await page.goto('http://127.0.0.1:5174/ios/index.html')
  await page.locator('#nand').setInputFiles(resolve('port/firmware/nvme-browser-source.img'))
  const result=await page.evaluate(async()=>{
    const source=`
      import {mountLocalDisks} from '${location.origin}/ios/local-disk.js';
      onmessage=({data:file})=>{try {
        const reader=new FileReaderSync(),size=65536;
        function mount(files,cacheBytes) {
          const nodes=new Map(),root={mount:{}},mod={WORKERFS:{},io:0};
          mod.FS={mkdir(){},ErrnoError:class extends Error{},
            mount(_,options){for(const {name,data} of options.blobs)nodes.set('/firmware/'+name,{
              size:data.size,contents:data,node_ops:{},stream_ops:{
                read(stream,buffer,offset,length,position){
                  mod.io++;
                  const bytes=new Uint8Array(reader.readAsArrayBuffer(data.slice(position,position+length)));
                  buffer.set(bytes,offset);return bytes.length;
                }
              }
            })},lookupPath(path){return {node:path==='/firmware'?root:nodes.get(path)}}};
          mountLocalDisks(mod,files,{cacheBytes});
          return {mod,node:name=>nodes.get('/firmware/'+name)};
        }
        function read(node,position,length) {
          const buffer=new Uint8Array(length+14).fill(0xcc);
          const count=node.stream_ops.read({},buffer,7,length,position);
          if(buffer.slice(0,7).some(x=>x!==0xcc)||buffer.slice(7+length).some(x=>x!==0xcc))throw Error('Read overwrote buffer guards');
          return buffer.slice(7,7+count);
        }
        const original=Uint8Array.from({length:size*4+123},(_,i)=>(i%251+Math.floor(i/4096))&255);
        const other=original.map(x=>x^255),expected=original.slice();
        const {mod,node}=mount([{name:'nvme.1',file:new Blob([original])},{name:'nvme.2',file:new Blob([other])}],size*2);
        let checks=0;
        function check(name,position,length,want=name==='nvme.1'?expected:other) {
          const actual=read(node(name),position,length),end=Math.min(position+length,want.length),count=Math.max(0,end-position);
          if(actual.length!==count||actual.some((x,i)=>x!==want[position+i]))throw Error('Wrong bytes at '+name+':'+position+'+'+length);
          if(mod.simuwebDiskCache.bytes>size*2)throw Error('Cache exceeded its byte budget');
          checks++;
        }
        check('nvme.1',0,4096);check('nvme.1',4096,4096);
        if(mod.simuwebDiskCache.stats.misses!==1||mod.simuwebDiskCache.stats.hits!==1)throw Error('Neighboring reads did not share a source page');
        check('nvme.1',size,4096);check('nvme.1',0,4096);
        check('nvme.1',size*2,4096);check('nvme.1',size,4096);
        if(mod.simuwebDiskCache.stats.evictions<2)throw Error('LRU eviction was not exercised');
        const patch=Uint8Array.from({length:11},(_,i)=>255-i),at=size-3;
        node('nvme.1').stream_ops.write({},patch,0,patch.length,at);expected.set(patch,at);
        check('nvme.1',at-9,30);check('nvme.1',0,size*2);
        check('nvme.2',0,4096);check('nvme.1',0,4096);
        check('nvme.1',original.length-10,100);check('nvme.1',original.length+1,100);
        let seed=0x12345678;
        for(let i=0;i<1000;i++){
          seed=(Math.imul(seed,1664525)+1013904223)>>>0;
          check(i%3?'nvme.1':'nvme.2',seed%(original.length+256),[1,4096,17000,65536,131072][i%5]);
        }
        const sourceBytes=new Uint8Array(reader.readAsArrayBuffer(node('nvme.1').contents));
        if(sourceBytes.some((x,i)=>x!==original[i]))throw Error('Overlay changed the source Blob');
        const integrity={checks,stats:{...mod.simuwebDiskCache.stats},cacheBytes:mod.simuwebDiskCache.bytes};
        const benchmark=[];
        for(const cacheBytes of [0,1024*1024]){
          const {mod,node}=mount([{name:'nvme.1',file}],cacheBytes),started=performance.now();let checksum=0;
          for(let i=0;i<2048;i++){
            const bytes=read(node('nvme.1'),i*4096,4096);
            checksum=(checksum+new DataView(bytes.buffer).getUint32(0,true))>>>0;
          }
          benchmark.push({cacheBytes,wallMs:performance.now()-started,sourceReads:cacheBytes?mod.simuwebDiskCache.stats.misses:mod.io,checksum,stats:mod.simuwebDiskCache.stats});
        }
        postMessage({integrity,benchmark});
      }catch(error){postMessage({error:String(error.stack||error)})}};
    `
    const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'})),worker=new Worker(url,{type:'module'})
    try{return await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('Disk cache test timed out')),60000)
      worker.onerror=e=>{clearTimeout(timeout);reject(Error(e.message))}
      worker.onmessage=({data})=>{clearTimeout(timeout);data.error?reject(Error(data.error)):resolve(data)}
      worker.postMessage(document.querySelector('#nand').files[0])
    })}finally{worker.terminate();URL.revokeObjectURL(url)}
  })
  assert(result.integrity.checks>1000)
  assert.equal(result.benchmark[0].checksum,result.benchmark[1].checksum)
  assert.equal(result.benchmark[0].sourceReads,2048)
  assert.equal(result.benchmark[1].sourceReads,128)
  writeFileSync('/private/tmp/simuweb-disk-cache-benchmark.json',JSON.stringify(result,null,2)+'\n')
  console.log(JSON.stringify(result,null,2))
  console.log('Bounded read cache preserves source bytes, overlay writes, file isolation, EOF and LRU eviction.')
}finally{await browser.close()}
