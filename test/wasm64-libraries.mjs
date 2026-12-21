import assert from 'node:assert/strict'
import {chromium} from 'playwright'

const browser=await chromium.launch({headless:true})
try {
  const page=await browser.newPage()
  await page.goto('http://127.0.0.1:5174/ios/index.html')
  for(const [name,expected] of [['ffi','MEMORY64_FFI_PASSED'],['glib','GLib callback']]) {
    const lines=await page.evaluate(async name=>{
      const base=new URL('/ios-memory64-probe/',location.origin).href
      const source=`
        import create from '${base}${name}.mjs';
        self.addEventListener('error',e=>postMessage({error:e.error?.stack||e.message}));
        create({locateFile:file=>'${base}'+file,
          print:text=>postMessage({line:String(text)}),printErr:text=>postMessage({line:String(text)}),
          onExit:code=>postMessage({done:code}),onAbort:text=>postMessage({error:String(text)})
        }).catch(error=>postMessage({error:error.stack||String(error)}));`
      const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}))
      const worker=new Worker(url,{type:'module'})
      try {
        return await new Promise((resolve,reject)=>{
          const lines=[]
          const timer=setTimeout(()=>reject(new Error(`Library test timed out: ${lines.join('\n')}`)),60000)
          worker.onerror=e=>{clearTimeout(timer);reject(new Error(e.message))}
          worker.onmessage=({data})=>{
            if(data.line) lines.push(data.line)
            if(data.error){clearTimeout(timer);reject(new Error(data.error))}
            if(data.done!==undefined){clearTimeout(timer);data.done===0?resolve(lines):reject(new Error(`Library test exited ${data.done}`))}
          }
        })
      } finally {worker.terminate();URL.revokeObjectURL(url)}
    },name)
    console.log(lines.join('\n'))
    assert(lines.some(line=>line.includes(expected)),`${name} did not report success`)
  }
} finally {await browser.close()}
