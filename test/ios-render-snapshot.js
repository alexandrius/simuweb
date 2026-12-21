// Read-only 23G90 renderer snapshot for the ios-browser.mjs inspect command.
// All addresses and structure offsets target the prepared iPhone12,1 / 23G90 image.
(async()=>{
 if(!window.__simuwebRamMapping)await (async()=>{
 const physicalBase=0x800000000n,bytes=4294967296;
 const anchors=[0x803004000n,0x806890530n,0x805e5f194n];
 const raw=async(a,n)=>Uint8Array.from(await window.__iosDebug(4,0,'0x'+a.toString(16),n));
 const expected=await Promise.all(anchors.slice(0,1).map(a=>raw(a,64)));
 const needle=new DataView(expected[0].buffer),words=new Uint32Array(window.__iosMemory.buffer);
 const low=needle.getUint32(0,true),high=needle.getUint32(4,true),matches=[],began=Date.now();
 // RAM is page aligned. Only inspect possible host pages instead of every word.
 for(let offset=0;offset<words.length-16;offset+=1024){
  if(words[offset]!==low||words[offset+1]!==high)continue;
  const base=offset*4-Number(anchors[0]-physicalBase);
  if(base<0||base+bytes>words.byteLength)continue;
  const actual=new Uint8Array(window.__iosMemory.buffer,offset*4,64);
  if(expected[0].every((v,i)=>v===actual[i]))matches.push({base,host:offset*4});
 }
 const verified=[];
 for(const candidate of matches){
  let valid=true;
  for(const address of anchors.slice(1)){
   const expected=await raw(address,64),actual=new Uint8Array(window.__iosMemory.buffer,candidate.base+Number(address-physicalBase),64);
   if(expected.some((v,i)=>v!==actual[i])){valid=false;break}
  }
  if(valid)verified.push(candidate);
 }
 if(verified.length!==1)throw Error('RAM mapping is not unique: '+JSON.stringify({matches,verified}));
 window.__simuwebRamMapping={base:verified[0].base,physicalBase:'0x800000000',bytes};
 return {mapping:window.__simuwebRamMapping,scanMs:Date.now()-began,verifiedAnchors:anchors.map(a=>'0x'+a.toString(16))};
})();
 if(!window.__simuwebRead)(()=>{
 const m=window.__simuwebRamMapping;if(!m)throw Error('Locate RAM first');
 const physicalBase=BigInt(m.physicalBase),mask48=(1n<<48n)-1n,mask39=(1n<<39n)-1n;
 const hex=v=>'0x'+v.toString(16),u64=(b,o=0)=>new DataView(b.buffer,b.byteOffset,b.byteLength).getBigUint64(o,true);
 const phys=(address,length)=>{
  const delta=BigInt(address)-physicalBase;
  if(delta<0n||delta+BigInt(length)>BigInt(m.bytes))throw Error('Physical address outside DRAM: '+hex(BigInt(address)));
  const end=BigInt(address)+BigInt(length);
  if(BigInt(address)<0x8fa2b4000n&&end>0x8f7fb4000n)throw Error('VRAM overlays DRAM; use the physical debug bridge for this range');
  return new Uint8Array(new Uint8Array(window.__iosMemory.buffer,m.base+Number(delta),length));
 };
 const translate=(root,va)=>{
  va=BigInt(va);let table=BigInt(root);
  for(const[shift,width]of[[36n,3n],[25n,11n],[14n,11n]]){
   const d=u64(phys(table+((va>>shift)&((1n<<width)-1n))*8n,8));
   if(!(d&1n))throw Error('Unmapped '+hex(va)+' root='+hex(BigInt(root)));
   if(shift===14n||(d&3n)===1n)return(d&((1n<<48n)-(1n<<shift)))+(va&((1n<<shift)-1n));
   table=d&((1n<<48n)-16384n);
  }
 };
 const read=(root,va,n)=>{
  va=BigInt(va);const result=new Uint8Array(n);let offset=0;
  while(offset<n){const take=Math.min(n-offset,16384-Number(va&16383n));result.set(phys(translate(root,va),take),offset);va+=BigInt(take);offset+=take}
  return result;
 };
 const k=p=>p&(1n<<38n)?(p&mask39)|0xffffff8000000000n:0n;
 const regs=window.__iosRegisters(),view=new DataView(window.__iosMemory.buffer);
 const roots=regs.filter(r=>r.env).map(r=>({cpu:r.cpu,root:view.getBigUint64(r.env+824,true)&mask48&~63n,tcr:view.getBigUint64(r.env+872,true)}));
 const expected=phys(0x806890530n,8),valid=[];
 for(const r of roots)try{
  const actual=read(r.root,0xfffffff00a890530n,8);
  if(actual.every((v,i)=>v===expected[i])&&!valid.some(v=>v.root===r.root))valid.push(r);
 }catch{}
 if(!valid.length)throw Error('No validated kernel root: '+JSON.stringify(roots,(_,v)=>typeof v==='bigint'?hex(v):v));
 const kr=(va,n)=>{for(const r of valid)try{return read(r.root,va,n)}catch{}throw Error('Unmapped kernel '+hex(va))};
 window.__simuwebRead={phys,translate,read,kr,u64,k,hex,mask39,root:valid[0].root};
 return {mapping:m,roots:roots.map(r=>({cpu:r.cpu,root:hex(r.root),tcr:hex(r.tcr)})),validKernelRoots:valid.map(r=>hex(r.root)),allproc:hex(k(u64(expected)))};
})();
 const processState=(()=>{
 const r=window.__simuwebRead;if(!r)throw Error('Initialize memory reader first');
 const {kr,phys,read,u64,k,hex,mask39}=r,processes=[],seen=new Set();
 let p=k(u64(phys(0x806890530n,8)));
 while(p&&!seen.has(hex(p))&&processes.length<500){
  seen.add(hex(p));const b=kr(p,0x600),view=new DataView(b.buffer),name=new TextDecoder().decode(b.slice(0x56c,0x58c)).split('\0')[0];
  const row={pid:view.getUint32(0x60,true),name,proc:hex(p),threads:[]};
  if(['backboardd','PreBoard','SpringBoard','launchd'].includes(name)){
   const head=p+0x7a0n,threadSeen=new Set();let t=k(u64(kr(head,8)));
   while(t&&t!==head&&!threadSeen.has(hex(t))&&row.threads.length<70){
    threadSeen.add(hex(t));
    try{
     const th=kr(t,0x3b0),map=k(u64(th,0x3a8)),pmap=k(u64(kr(map+0x58n,8))),root=u64(kr(pmap+8n,8)),u=kr(u64(th,0xb0),0x128),pc=u64(u,0x108)&mask39;
     const thread={thread:hex(t),root:hex(root),pc:hex(pc),fp:hex(u64(u,0xf0)&mask39),sp:hex(u64(u,0x100)&mask39)};
     if(pc>=0x232b00000n&&pc<0x292b00000n){
      const guess=(pc&~16383n)-(0x232b38cd4n&~16383n);
      for(const pageOffset of [0,...Array.from({length:128},(_,i)=>i%2?-(i+1)/2:(i+2)/2)]){
       const slide=guess+BigInt(pageOffset)*16384n;
       if(slide<0n||slide>=0x60000000n)continue;
       let code;try{code=read(root,0x232b38cccn+slide,16)}catch{continue}
       const dv=new DataView(code.buffer);
       if(dv.getUint32(0,true)===0x928005d0&&dv.getUint32(4,true)===0xd4001001&&dv.getUint32(8,true)===0xd65f03c0&&dv.getUint32(12,true)===0x928005f0){
        thread.slide=hex(slide);
        window.__simuwebGraphics={...(window.__simuwebGraphics||{}),slide:hex(slide),begin:hex(0x183f48000n+slide),end:hex(0x183f50000n+slide)};
        if(name==='backboardd')Object.assign(window.__simuwebGraphics,{root:hex(root),proc:hex(p)});
        break;
       }
      }
     }
     row.threads.push(thread);
    }catch(e){row.threads.push({thread:hex(t),error:e.message})}
    const th=kr(t,0x398);t=k(u64(th,0x390));
   }
  }
  processes.push(row);p=k(u64(b));
 }
 return {processes,graphics:window.__simuwebGraphics||null};
})();
 if(!processState.processes.some(p=>p.name==='backboardd')||!window.__simuwebGraphics?.proc)return {processState,waiting:'backboardd'};
 const stackState=(()=>{
 const r=window.__simuwebRead,g=window.__simuwebGraphics;if(!g?.proc)throw Error('Backboardd is not ready');
 const {kr,read,k,u64,hex,mask39}=r,proc=BigInt(g.proc),root=BigInt(g.root),head=proc+0x7a0n,threads=[],seen=new Set();
 let t=k(u64(kr(head,8)));
 while(t&&t!==head&&!seen.has(hex(t))&&threads.length<100){
  seen.add(hex(t));const th=kr(t,0x3b0),next=k(u64(th,0x390)),row={thread:hex(t),frames:[]};
  try{
   const u=kr(u64(th,0xb0),0x128);row.pc=hex(u64(u,0x108)&mask39);let fp=u64(u,0xf0)&mask39;
   for(let i=0;fp&&i<30;i++){
    const frame=read(root,fp,16),lr=u64(frame,8)&mask39,next=u64(frame)&mask39;row.frames.push(hex(lr));
    if(lr===0x1841cebbcn+BigInt(g.slide))row.server=hex(u64(read(root,fp-8n,8))&mask39);
    if(next<=fp)break;fp=next;
   }
  }catch(e){row.error=e.message}
  threads.push(row);t=next;
 }
 return {proc:g.proc,root:g.root,slide:g.slide,threads};
})();
 const g=window.__simuwebGraphics,r=window.__simuwebRead,root=BigInt(g.root);
 g.servers=[...new Set([...(g.servers||[]),...stackState.threads.map(t=>t.server).filter(Boolean)])];
 const result=(()=>{
 const r=window.__simuwebRead,g=window.__simuwebGraphics;if(!r||!g?.root)throw Error('Backboardd user pmap is not ready');
 const {read,kr,u64,k,hex,mask39}=r,root=BigInt(g.root),slide=BigInt(g.slide);
 const ptr=a=>u64(read(root,a,8))&mask39,records=window.__iosTbTraceRead(),candidates=new Set();
 const add=value=>{const a=BigInt(value)&mask39;if(a>0x100000000n)candidates.add(hex(a))};
 for(const address of g.servers||[])add(address);
 for(const record of records){
  const pc=BigInt(record.pc)-slide;
  if(pc===0x183f485b8n)add(record.regs[4]);
  if(pc>=0x183f48608n&&pc<0x183f48c34n)add(record.regs[19]);
  if(pc===0x183f4ad50n)add(record.regs[0]);
  if(pc>=0x183f4add4n&&pc<0x183f4f930n)add(record.regs[23]);
 }
 const servers=[];
 for(const address of candidates)try{
  const server=BigInt(address),raw=read(root,server,2048);
  if((u64(raw)&mask39)!==0x1ee982238n+slide)continue;
  const display=ptr(server+0x60n),displayBytes=read(root,display,1024),state=ptr(display+0x300n),contextCount=Number(u64(raw,0x80)),contextArray=u64(raw,0x70)&mask39,contexts=[];
  if(contextCount>20)throw Error('Unexpected context count');
  for(let i=0;i<contextCount;i++){
   const context=ptr(contextArray+BigInt(i)*16n),bytes=read(root,context,0x300),view=new DataView(bytes.buffer);
   const handle=u64(bytes,0x118)&mask39,handleData=handle?read(root,handle,1024):null;
   let layerData=null,layerStateData=null;
   if(handleData)try{const p=u64(handleData,16)&mask39;layerData={pointer:hex(p),bytes:Array.from(read(root,p,1024))};const s=u64(Uint8Array.from(layerData.bytes),24)&mask39;layerStateData={pointer:hex(s),bytes:Array.from(read(root,s,1024))}}catch{}
   contexts.push({address:hex(context),flags:hex(BigInt(view.getUint32(0xc,true))),rootLayerId:hex(u64(bytes,0x110)),rootLayerHandle:hex(handle),visible:view.getUint32(0x160,true),nextTime:view.getFloat64(0x290,true),bytes:Array.from(bytes),handleBytes:handleData?Array.from(handleData):[],layerData,layerStateData});
  }
  const v=new DataView(raw.buffer),f64=o=>{const value=v.getFloat64(o,true);return Number.isFinite(value)?value:String(value)};
  let stackUpdate=null;
  const point=records.find(record=>{
   const pc=BigInt(record.pc)-slide;
   return pc>=0x183f4c350n&&pc<0x183f4c700n&&(BigInt(record.regs[23])&mask39)===server;
  });
  if(point)try{
   const update=BigInt(point.regs[19])+0x500n,bytes=read(root,update,0x300);
   stackUpdate={address:hex(update),flags:hex(u64(bytes,0x130)),bytes:Array.from(bytes)};
  }catch{}
  servers.push({server:address,display:hex(display),displayId:new DataView(displayBytes.buffer).getUint32(0x18,true),lastRender:f64(0x120),pending:f64(0x4b8),lastVsync:hex(u64(raw,0x560)),lastSwap:hex(u64(raw,0x568)),softwareRenderer:hex(u64(raw,0xc0)&mask39),softwareContext:hex(u64(raw,0xc8)&mask39),displayFlags:hex(BigInt(new DataView(displayBytes.buffer).getUint32(0x388,true))),state:hex(state),stateBytes:Array.from(read(root,state,32)),contextCount,contexts,stackUpdate,serverBytes:Array.from(raw),displayBytes:Array.from(displayBytes)});
 }catch{}
 window.__simuwebGraphics.servers=servers.map(s=>s.server);
 return {root:g.root,slide:g.slide,traceEntries:records.length,serverCandidates:candidates.size,servers};
})();
 const ptr=(bytes,offset)=>r.u64(bytes,offset)&r.mask39;
 const tree=first=>{
  const nodes=[],seen=new Set();
  const visit=(a,depth)=>{
   if(!a||depth>80||seen.size>=300||seen.has(String(a)))return;seen.add(String(a));
   const b=r.read(root,a,0x120),v=new DataView(b.buffer),layer=ptr(b,0x20),l=layer?r.read(root,layer,0xa0):null;
   const lv=l?new DataView(l.buffer):null,content=l?ptr(l,0x68):0n;
   nodes.push({node:r.hex(a),depth,flags:r.hex(r.u64(b,0x18)),position:lv?[lv.getFloat64(0x38,true),lv.getFloat64(0x40,true)]:null,bounds:lv?Array.from({length:4},(_,i)=>lv.getFloat64(0x48+8*i,true)):null,translation:Array.from({length:3},(_,i)=>v.getFloat64(0x40+8*i,true)),localRect:Array.from(new Int32Array(b.buffer,0xa0,4)),drawingRect:Array.from(new Int32Array(b.buffer,0xb0,4)),contentRect:Array.from(new Int32Array(b.buffer,0xc0,4)),contentKind:content?r.read(root,content+12n,1)[0]:null});
   let child=ptr(b,0x60),last=ptr(b,0x68);
   for(let i=0;child&&child!==a+0x60n&&i<300;i++){visit(child,depth+1);if(child===last)break;child=ptr(r.read(root,child,8),0)}
  };
  visit(first,0);return nodes;
 };
 for(const server of result.servers)for(const context of server.contexts){
  const h=Uint8Array.from(context.handleBytes);context.layerTree=h.length?tree(ptr(h,0x28)):[];
 }
 return {time:new Date().toISOString(),frames:window.__iosFrames,processCount:processState.processes.length,...result};
})()
