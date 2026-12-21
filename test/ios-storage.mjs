import assert from 'node:assert/strict'
import { openSync, readSync, closeSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const file = resolve(process.env.IOS_NAND || 'port/firmware/nvme-browser-source.img')
const runtime = process.env.IOS_STORAGE_RUNTIME || 'ios-qemu'
const cacheBytes = Number(process.env.IOS_DISK_CACHE_MIB || 0) * 1024 * 1024
const fd = openSync(file, 'r')
const table = Buffer.alloc(512)
readSync(fd, table, 0, 512, 1024)
const partition = Number(table.readBigUInt64LE(32)) * 512
const offsets = [0, 512, partition, 2 ** 30 + 512, 2 ** 32 + 512,
  ...[0x7e0384, 0x7e0063, 0x7dff49].map((block) => partition + block * 4096)]
const expected = offsets.map((offset) => {
  const data = Buffer.alloc(4096)
  assert.equal(readSync(fd, data, 0, data.length, offset), 4096)
  let hash = 2166136261
  for (const byte of data) hash = Math.imul(hash ^ byte, 16777619) >>> 0
  return `block ${offset} ${hash.toString(16).padStart(8, '0')}`
})
closeSync(fd)
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:5174/ios/index.html')
  await page.locator('#nand').setInputFiles(file)
  const output = await page.evaluate(async ({offsets,runtime,cacheBytes}) => {
    const source = `
      self.onmessage = async ({data}) => {
        const {mountLocalDisks} = await import(data.base + '/ios/local-disk.js');
        const {default:create} = await import(data.base + '/' + data.runtime + '/storage-test.mjs');
        await create({
          arguments: data.offsets.map(String),
          mainScriptUrlOrBlob: data.base + '/' + data.runtime + '/storage-test.mjs',
          locateFile: name => data.base + '/' + data.runtime + '/' + name,
          preRun: [mod => mountLocalDisks(mod, [{name:'nvme.1',file:data.file}], {cacheBytes:data.cacheBytes})],
          print: text => postMessage({line:text}), printErr: text => postMessage({diagnostic:text}),
          onAbort: text => postMessage({error:String(text)}),
          onExit: code => postMessage({done:code}),
        });
      };`
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    const worker = new Worker(url, { type: 'module' })
    const lines = []
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Storage test timed out')), 60000)
        worker.onerror = (event) => { clearTimeout(timer); reject(new Error(event.message)) }
        worker.onmessage = ({data}) => {
          if (data.line) lines.push(data.line)
          if (data.error) { clearTimeout(timer); reject(new Error(data.error)) }
          if (data.done !== undefined) { clearTimeout(timer); data.done ? reject(new Error(`exit ${data.done}`)) : resolve(lines) }
        }
        worker.postMessage({ base: location.origin, runtime, offsets, cacheBytes, file: document.querySelector('#nand').files[0] })
      })
    } finally { worker.terminate(); URL.revokeObjectURL(url) }
  }, {offsets,runtime,cacheBytes})
  assert.deepEqual(output.filter((line) => line.startsWith('block ')), expected)
  assert(output.includes('overlay passed'))
  console.log(output.join('\n'))
  console.log(`Browser C pread matches the source image; session overlay read/write passed (cache ${cacheBytes} bytes).`)
} finally { await browser.close() }
