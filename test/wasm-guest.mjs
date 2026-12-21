import {chromium} from 'playwright'

// A small virt fixture tests the translator; the iOS target remains t8030.
export async function runGuest(file, env, finish, runtime = 'ios-qemu', icount = null, ramMiB = 128, tbMiB = null, cpuModel = 'cortex-a53', traceRange = null, execution = {}) {
  const smp=execution.smp ?? 1, thread=execution.parallel ? 'multi' : 'single'
  const globalCache=execution.globalCache ?? 0
  if(!Number.isInteger(globalCache)||globalCache<0||globalCache>360000||(globalCache>0&&globalCache<16))throw new Error('Invalid shared fixture cache budget')
  if(!Number.isInteger(smp)||smp<1||smp>8)throw new Error('Invalid fixture CPU count')
  if(execution.parallel&&icount!==null)throw new Error('Parallel TCG cannot use instruction counting')
  if(icount!==null && (!Number.isInteger(icount) || icount<0 || icount>10)) throw new Error('Invalid test instruction clock')
  if(!Number.isInteger(ramMiB) || ramMiB<16 || ramMiB>4096) throw new Error('Invalid test RAM size')
  if(tbMiB!==null && (!Number.isInteger(tbMiB) || tbMiB<16 || tbMiB>2048)) throw new Error('Invalid test translation cache size')
  if(!['cortex-a53','max'].includes(cpuModel)) throw new Error('Invalid fixture CPU model')
  const budget=process.env.TEST_WASM_TIERING_BUDGET
  if(budget!==undefined&&(!/^\d+$/.test(budget)||Number(budget)<1||Number(budget)>100000000))throw new Error('Invalid WASM tiering budget')
  const browser=await chromium.launch({headless:true,args:budget===undefined?[]:[`--js-flags=--wasm-tiering-budget=${budget}`]})
  try {
    const page=await browser.newPage()
    const trace=process.env.TEST_GUEST_TRACE === '1'
    const browserReports=[]
    page.on('console',message=>{
      const text=message.text()
      if(text.startsWith('WASM_MODULE_CACHE ') || text.startsWith('WASM_JIT_PROFILE '))browserReports.push(text)
      if(trace)console.log('guest:',text)
    })
    await page.goto('http://127.0.0.1:5174/ios/index.html')
    const result=await page.evaluate(async ({file,env,finish,runtime,icount,ramMiB,tbMiB,cpuModel,trace,traceRange,smp,thread,cacheStats,globalCache,captureModules}) => {
      const base=location.origin
      const source=`
        try {
        postMessage('Fixture: importing runtime');
        const {default:create}=await import('${base}/${runtime}/qemu-system-aarch64.mjs');
        postMessage('Fixture: runtime imported');
        const response=await fetch('${base}/ios-qemu/${file}');
        if(!response.ok)throw new Error('Cannot load guest fixture: '+response.status);
        const kernel=new Uint8Array(await response.arrayBuffer());
        let mod;
        const traceRange=${JSON.stringify(traceRange)};
        const emit=text=>{
          text=String(text);
          if(${captureModules}&&mod&&new RegExp(${JSON.stringify(finish)}).test(text)){
            const words=new Uint32Array(mod.simuwebMemory.buffer),bytes=new Uint8Array(words.buffer);
            let captured=0;
            for(let i=1;i+1<words.length&&captured<256;i++){
              if(words[i]!==0x6d736100||words[i+1]!==1)continue;
              const size=words[i-1],at=i*4;
              if(size<8||size>1048576||at+size>bytes.length)continue;
              const code=bytes.slice(at,at+size);
              if(!WebAssembly.validate(code))continue;
              const compiled=new WebAssembly.Module(code);
              if(!WebAssembly.Module.exports(compiled).some(e=>e.name==='start'))continue;
              let binary='';for(let start=0;start<code.length;start+=8192)binary+=String.fromCharCode(...code.subarray(start,start+8192));
              postMessage('WASM_COMPILED_MODULE '+btoa(binary));captured++;
            }
          }
          if(${cacheStats}&&mod&&mod._simuweb_wasm_cache_state&&new RegExp(${JSON.stringify(finish)}).test(text)){
            const base=Number(mod._simuweb_wasm_cache_state()),view=new DataView(mod.simuwebMemory.buffer),rows=[];
            for(let core=0;core<64;core++){
              const at=base+core*32,p=Number(view.getBigUint64(at,true));
              if(!p)continue;
              rows.push({core,active:view.getUint32(p,true),created:view.getUint32(Number(view.getBigUint64(at+8,true)),true),retired:view.getUint32(Number(view.getBigUint64(at+16,true)),true),budget:view.getUint32(Number(view.getBigUint64(at+24,true)),true)});
            }
            postMessage('WASM_JIT_COUNTERS '+JSON.stringify(rows));
          }
          if(traceRange&&mod&&new RegExp(${JSON.stringify(finish)}).test(text)){
            const at=Number(mod._simuweb_tb_trace_state()),memory=mod.simuwebMemory;
            const header=new Uint32Array(memory.buffer,at,4),view=new DataView(memory.buffer);
            const count=Math.min(Atomics.load(header,1),header[2]);
            const records=Array.from({length:count},(_,i)=>{
              const start=at+32+i*header[3],hex=off=>'0x'+view.getBigUint64(start+off,true).toString(16);
              return {pc:hex(0),env:hex(8),regs:Array.from({length:32},(_,r)=>hex(16+r*8))};
            });
            postMessage('WASM_TB_TRACE '+JSON.stringify({count,capacity:header[2],recordSize:header[3],records}));
          }
          postMessage(text);
        };
        mod=await create({noInitialRun:true,
          mainScriptUrlOrBlob:'${base}/${runtime}/qemu-system-aarch64.mjs',
          locateFile:name=>'${base}/${runtime}/'+name,
          print:emit,printErr:emit,
          preRun:[m=>{postMessage('Fixture: preparing guest');Object.assign(m.ENV,${JSON.stringify(env)});postMessage('Fixture: environment ready');m.FS.writeFile('/guest.bin',kernel);postMessage('Fixture: guest file ready')}],
          onRuntimeInitialized:()=>postMessage('Fixture: constructors finished'),
        });
        postMessage('Fixture: runtime initialized');
        if(${globalCache}){
          if(!mod._simuweb_wasm_global_cache_limit_state)throw Error('Runtime has no shared cache budget control');
          Atomics.store(new Uint32Array(mod.simuwebMemory.buffer,Number(mod._simuweb_wasm_global_cache_limit_state()),1),0,${globalCache});
        }
        if(traceRange){
          if(!mod._simuweb_tb_trace_state)throw new Error('Runtime has no TB trace buffer');
          const at=Number(mod._simuweb_tb_trace_state()),memory=mod.simuwebMemory;
          const view=new DataView(memory.buffer),header=new Uint32Array(memory.buffer,at,4);
          view.setBigUint64(at+16,BigInt(traceRange[0]),true);
          view.setBigUint64(at+24,BigInt(traceRange[1]),true);
          Atomics.store(header,0,1);
        }
        mod.callMain(['-nodefaults','-M','virt','-cpu','${cpuModel}','-smp','${smp}','-m','${ramMiB}M',
          '-kernel','/guest.bin','-accel','tcg,thread=${thread}${tbMiB===null?'':`,tb-size=${tbMiB}`}','-display','none',
          '-serial','stdio','-monitor','none',...${JSON.stringify(icount===null?[]:['-icount',`shift=${icount},sleep=off`])}]);
        postMessage('Fixture: main invoked');
        } catch(error) { postMessage('Fixture error: '+(error.stack||String(error))); }
        `
      const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}))
      const worker=new Worker(url,{type:'module'})
      try {
        return await new Promise((resolve,reject)=>{
          const lines=[]
          const timer=setTimeout(()=>reject(new Error(`Guest timed out: ${lines.join('\n')}`)),120000)
          worker.onerror=event=>{clearTimeout(timer);reject(new Error(event.message))}
          worker.onmessage=({data})=>{
            lines.push(data)
            if(trace)console.log(String(data))
            if(String(data).startsWith('Fixture error:') || /unable to find CPU model|Aborted\(|RuntimeError:/.test(String(data))){clearTimeout(timer);reject(new Error(data));return}
            if(new RegExp(finish).test(data)){clearTimeout(timer);resolve(lines)}
          }
        })
      } finally {worker.terminate();URL.revokeObjectURL(url)}
    },{file,env,finish,runtime,icount,ramMiB,tbMiB,cpuModel,trace,traceRange,smp,thread,cacheStats:Boolean(execution.cacheStats),globalCache,captureModules:Boolean(execution.captureModules)})
    return result.concat(browserReports)
  } finally {await browser.close()}
}
