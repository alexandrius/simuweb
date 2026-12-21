import assert from 'node:assert/strict'
import { chromium } from 'playwright'

// Inferno's SIO protocol returns ACK, outstanding tagged completions, then a
// tag-zero COMPLETE marking channel idle. STOP is valid after DMA already ended.
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:5174/ios/index.html')
  const results = await page.evaluate(async (runtime) => {
    const code = `
      import createQemu from '${location.origin}/${runtime}/qemu-system-aarch64.mjs';
      onmessage = async () => {
        try {
          const module = await createQemu({noInitialRun:true,print(){},printErr(){}});
          const cases=[];
          for(const [mapped,completed] of [[0,0],[1,17],[1,0],[0,0]]) {
            const p=Number(module._simuweb_sio_stop_probe(mapped,completed));
            const v=new DataView(module.simuwebMemory.buffer,p,40),messages=[];
            for(let i=0;i<v.getUint32(0,true);i++) {
              const m=v.getBigUint64(8+i*8,true);
              messages.push({ep:Number(m&255n),tag:Number((m>>8n)&255n),op:Number((m>>16n)&255n),param:Number((m>>24n)&255n),data:Number(m>>32n)});
            }
            cases.push({mapped,completed,remainingMapped:v.getUint32(4,true),messages});
          }
          postMessage({cases});
        }catch(error){postMessage({error:String(error.stack||error)})}
      };
    `
    const worker = new Worker(URL.createObjectURL(new Blob([code], {type:'text/javascript'})), {type:'module'})
    try {
      return await new Promise((resolve,reject) => {
        worker.onmessage=({data})=>data.error?reject(Error(data.error)):resolve(data.cases)
        worker.onerror=event=>reject(Error(event.message))
        worker.postMessage(null)
      })
    } finally { worker.terminate() }
  }, process.env.IOS_TEST_RUNTIME || 'ios-qemu64-touch-v8-cached')
  const ack={ep:23,tag:0x55,op:101,param:0,data:0}
  const idle={ep:23,tag:0,op:104,param:0,data:0}
  for(const result of results) {
    assert.equal(result.remainingMapped,0)
    assert.deepEqual(result.messages,result.mapped
      ? [ack,{ep:23,tag:0x22,op:104,param:0x80,data:result.completed},idle]
      : [ack,idle])
  }
  console.log('SIO STOP acknowledges idle channels, completes partial transfers and reports tag-zero channel idle in order.')
} finally { await browser.close() }
