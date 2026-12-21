import assert from 'node:assert/strict'
import {chromium} from 'playwright'
import {profileBrowserWorkers} from './profile-browser-workers.mjs'

const browser=await chromium.launch({headless:true})
try {
  const page=await browser.newPage()
  await page.goto('http://127.0.0.1:5174/ios/index.html')
  await page.evaluate(async()=>{
    const code=`let instance;
      onmessage=async({data})=>{
        if(data==='load'){
          // A blob worker has no usable base URL, so resolve the fixture explicitly.
          instance=(await WebAssembly.instantiateStreaming(fetch(location.origin+'/test/generated/worker-profile.wasm'))).instance;
          postMessage('ready');
        }else{
          const end=performance.now()+1800;
          while(performance.now()<end){instance.exports.spin(100000);await new Promise(r=>setTimeout(r,0))}
          postMessage('done');
        }
      }`
    const url=URL.createObjectURL(new Blob([code],{type:'text/javascript'}))
    window.__profileTestWorker=new Worker(url)
    await new Promise((resolve,reject)=>{
      window.__profileTestWorker.onmessage=()=>resolve()
      window.__profileTestWorker.onerror=e=>reject(Error(e.message))
      window.__profileTestWorker.postMessage('load')
    })
  })
  const profiles=await profileBrowserWorkers(browser,{durationMs:2200,match:url=>url.startsWith('blob:'),outputDirectory:'/private/tmp/simuweb-worker-profile-test',
    onStarted:()=>page.evaluate(()=>window.__profileTestWorker.postMessage('spin'))})
  assert(profiles.length)
  assert(profiles.some(p=>p.samples>0))
  assert(profiles.some(p=>p.top.some(node=>/spin|wasm/.test(node.name+' '+node.url))))
  console.log(JSON.stringify(profiles.map(({profile,...rest})=>rest),null,2))
  console.log('Browser worker CPU sampling records WebAssembly execution without a Node inspector.')
}finally{await browser.close()}
