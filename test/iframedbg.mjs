import { chromium } from 'playwright'
const b=await chromium.launch({headless:true}); const p=await b.newPage()
p.on('console',m=>console.log('console',m.type(),m.text()))
p.on('pageerror',e=>console.log('pageerror',e.message))
await p.goto('http://127.0.0.1:5174/?view=browser')
await p.waitForTimeout(15000)
console.log('frames', p.frames().map(f=>f.url()))
const f=p.frames().find(f=>f.url().includes('unkernel-loop'))
if(f){ console.log('frame state', await f.evaluate(()=>({has:!!window.__l, text:(window.__l?.text||'').slice(-400), err:window.__l?.error||null})).catch(e=>String(e))) }
console.log('parent access', await p.evaluate(()=>{const fr=document.querySelector('iframe'); try{const w=fr.contentWindow; return {href:w.location.href, has:!!w.__l, text:(w.__l?.text||'').slice(-200), err:w.__l?.error||null}}catch(e){return String(e)}}))
await b.close()
