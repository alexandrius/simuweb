import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

// Recorded transport vectors from this guest kernel's C1FC2,3 personality.
// Compare the entire wire reply, including both CRCs and all padding.
const fixture = JSON.parse(await fs.readFile(new URL('./fixtures/ios-touch-c1fc2-3-challenge.json', import.meta.url)))
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:5174/ios/index.html')
  const runtime = process.env.IOS_TEST_RUNTIME || 'ios-qemu64-touch-v7-cached'
  const result = await page.evaluate(async ({fixture, runtime}) => {
    const source = `
      import createIosQemu from '${location.origin}/${runtime}/qemu-system-aarch64.mjs';
      onmessage = async ({data}) => {
        try {
          const module = await createIosQemu({noInitialRun: true, print() {}, printErr() {}});
          const results = [];
          for (const modern of [0, 1]) {
            const pointer = Number(module._simuweb_touch_protocol_probe(modern));
            const steps = [];
            for (const step of data.sequence) {
              const input = Uint8Array.from(atob(step.Tx), c => c.charCodeAt(0));
              const heap = new Uint8Array(module.simuwebMemory.buffer);
              heap.set(input, pointer);
              const count = module._simuweb_touch_protocol_transfer(input.length);
              const output = new Uint8Array(module.simuwebMemory.buffer, pointer + 1024, input.length);
              steps.push({ count, output: btoa(String.fromCharCode(...output)) });
            }
            results.push({modern, steps});
          }
          const pointer = Number(module._simuweb_touch_protocol_probe(1));
          if (module._simuweb_touch_protocol_contact(3, 1234, 5678) !== 0) throw Error('Contact probe failed');
          const input = Uint8Array.from(atob(data.sequence[2].Tx), c => c.charCodeAt(0));
          new Uint8Array(module.simuwebMemory.buffer).set(input, pointer);
          module._simuweb_touch_protocol_transfer(input.length);
          const contact = btoa(String.fromCharCode(...new Uint8Array(module.simuwebMemory.buffer, pointer + 1024, input.length)));
          const corners = [[0,0],[32767,0],[0,32767],[32767,32767]].map(([x,y]) => {
            const packed = module._simuweb_touch_protocol_coordinates(x,y);
            return [(packed << 16) >> 16, packed >> 16];
          });
          postMessage({results, contact, corners});
        } catch (error) { postMessage({error: error.stack || String(error)}); }
      };
    `
    const worker = new Worker(URL.createObjectURL(new Blob([source], {type:'text/javascript'})), {type:'module'})
    try {
      return await new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('Controller protocol test timed out')), 120000)
        worker.onerror = event => { clearTimeout(deadline); reject(new Error(event.message)) }
        worker.onmessage = ({data}) => { clearTimeout(deadline); data.error ? reject(new Error(data.error)) : resolve(data) }
        worker.postMessage(fixture)
      })
    } finally { worker.terminate() }
  }, {fixture, runtime})
  for (const response of result.results) {
    for (let i = 0; i < response.steps.length; i++) {
      assert.equal(response.steps[i].count, Buffer.from(fixture.sequence[i].Tx,'base64').length)
      const expected = fixture.sequence[i].ExpectedRx
      if (!expected) continue
      const actual = Buffer.from(response.steps[i].output, 'base64')
      if (response.modern || i === 1) assert.deepEqual(actual, Buffer.from(expected, 'base64'), `modern=${response.modern}, transaction=${i}`)
      else assert.notDeepEqual(actual, Buffer.from(expected,'base64'), 'Legacy reply must reproduce the driver mismatch')
    }
  }
  const contact = Buffer.from(result.contact, 'base64')
  assert.equal(contact[20], 0x75)
  if (process.env.IOS_TOUCH_CONTACT_OUT) {
    await fs.writeFile(process.env.IOS_TOUCH_CONTACT_OUT, contact.subarray(20, 82))
    await fs.writeFile(process.env.IOS_TOUCH_CONTACT_OUT + '.packet', contact)
  }
  const surface = Buffer.from(fixture.surfaceDescription,'base64')
  assert.equal(surface[0], 0xd9)
  const minX=surface.readInt16LE(9), minY=surface.readInt16LE(11), maxX=surface.readInt16LE(13), maxY=surface.readInt16LE(15)
  const expectedCorners = [[minX,maxY],[maxX,maxY],[minX,minY],[maxX,minY]]
  result.corners.forEach((point,i) => point.forEach((value,axis) => assert(Math.abs(value-expectedCorners[i][axis])<=1, `Calibrated corner ${i}, axis ${axis}`)))
  assert.equal(result.corners[2][1],minY,'The bottom edge must be reachable')
  console.log('All four touchscreen corners match the guest kernel calibration, including the negative bottom edge.')
  console.log('C1FC2,3 challenge: ACK and complete 516-byte response match the guest driver exactly.')
  console.log('Legacy response reproduces the mismatch. No guest machine was started.')
} finally { await browser.close() }
