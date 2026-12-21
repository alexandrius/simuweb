import fs from 'node:fs';
const work='/tmp/opencode/simuweb-full.71';
const frame=work+'/app-frame.png';
const focus=work+'/app-focus';
const hold=work+'/app-focus.wake';
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
async function simhidTouch(){
  for (const phase of ['down','up']) {
    await fetch('http://127.0.0.1:5191/touch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phase,x:0.5,y:0.03}),signal:AbortSignal.timeout(5000)}).catch(()=>{});
    if (phase==='down') await sleep(90);
  }
}
let last='';
console.log('wake_watch started');
for(;;){
  await sleep(1500);
  try {
    if(!fs.existsSync(frame)) continue;
    const st=fs.statSync(frame);
    const sig=st.mtimeMs+':'+st.size;
    if(sig===last) continue;
    last=sig;
    if(!fs.existsSync(focus)) continue;
    fs.renameSync(focus,hold);
    try { await simhidTouch(); } catch {}
    if(fs.existsSync(hold) && !fs.existsSync(focus)) { try{fs.renameSync(hold,focus);}catch{} }
    console.log('woke for frame', sig);
  } catch(e) { console.log('err', String(e)); }
}
