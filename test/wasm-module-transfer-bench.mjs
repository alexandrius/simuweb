import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const directory = process.argv[2]
if (!directory) throw new Error('Usage: node test/wasm-module-transfer-bench.mjs CAPTURED_MODULE_DIRECTORY')
const templates = readdirSync(directory)
  .filter(name => /^module-\d+\.wasm$/.test(name)).sort()
  .map(name => readFileSync(join(directory, name)).toString('base64'))
assert(templates.length, 'No generated translation modules found')

const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:5174/ios/index.html')
  const samples = await page.evaluate(async templates => {
    const now = () => performance.timeOrigin + performance.now()
    const stamp = now.toString()
    const workerSource = `
      const now = ${stamp};
      let port, retained;
      self.onmessage = ({ data }) => {
        if (data.port) {
          port = data.port;
          port.onmessage = ({ data }) => {
            const started = now();
            retained = data.mode === 'transfer'
              ? data.payload.map(entry => entry.module)
              : data.payload.map(bytes => new WebAssembly.Module(bytes));
            const finished = now();
            if (retained.some(module => !WebAssembly.Module.exports(module).some(item => item.name === 'start'))) {
              throw Error('Invalid generated translation module');
            }
            self.postMessage({ receiveMs: started - data.sentAt, receiverMs: finished - started, totalMs: finished - data.sentAt });
          };
          self.postMessage('ready');
          return;
        }
        retained = data.mode === 'cold' ? [] : data.bytes.map(bytes => new WebAssembly.Module(bytes));
        // Include the original bytes a real cache needs for an exact match.
        const payload = data.mode === 'transfer'
          ? retained.map((module, index) => ({ bytes: data.bytes[index], module }))
          : data.bytes;
        port.postMessage({ mode: data.mode, sentAt: now(), payload });
      };
    `
    const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }))
    const source = new Worker(url)
    const receiver = new Worker(url)
    const nextMessage = worker => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Worker response timed out')), 10000)
      worker.onmessage = event => { clearTimeout(timer); resolve(event.data) }
      worker.onerror = event => { clearTimeout(timer); reject(Error(event.message)) }
    })
    try {
      const channel = new MessageChannel()
      const ready = Promise.all([nextMessage(source), nextMessage(receiver)])
      source.postMessage({ port: channel.port1 }, [channel.port1])
      receiver.postMessage({ port: channel.port2 }, [channel.port2])
      await ready

      const binary = templates.map(template => Uint8Array.from(atob(template), char => char.charCodeAt(0)))
      let salt = 0
      const results = []
      for (const batch of [1, 16, 128, 512]) {
        for (let repeat = 0; repeat < 9; repeat++) {
          const modes = ['cold', 'warm', 'transfer']
          for (let index = 0; index < modes.length; index++) {
            const mode = modes[(index + repeat) % modes.length]
            const bytes = Array.from({ length: batch }, (_, index) => {
              const template = binary[(repeat + index) % binary.length]
              const variant = new Uint8Array(template.length + 7)
              variant.set(template)
              // Unique custom-section bytes isolate native-cache entries across trials.
              variant.set([0, 5, 0], template.length)
              new DataView(variant.buffer).setUint32(template.length + 3, salt++, true)
              return variant
            })
            const result = nextMessage(receiver)
            source.postMessage({ mode, bytes })
            results.push({ batch, mode, ...(await result) })
          }
        }
      }
      return results
    } finally {
      source.terminate()
      receiver.terminate()
      URL.revokeObjectURL(url)
    }
  }, templates)
  assert.equal(samples.length, 108)
  const medians = []
  for (const batch of [1, 16, 128, 512]) {
    for (const mode of ['cold', 'warm', 'transfer']) {
      const matching = samples.filter(sample => sample.batch === batch && sample.mode === mode)
      const median = field => matching.map(sample => sample[field]).sort((a, b) => a - b)[4]
      medians.push({ batch, mode, receiveMs: median('receiveMs'), receiverMs: median('receiverMs'), totalMs: median('totalMs') })
    }
  }
  console.log(JSON.stringify({ chromium: browser.version(), templates: templates.length, medians, samples }, null, 2))
} finally {
  await browser.close()
}
