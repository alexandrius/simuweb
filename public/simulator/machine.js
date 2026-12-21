import { loadMachO } from './macho.js'

const runtime = new URL('../ios-qemu/qemu-system-aarch64.mjs', import.meta.url)
const emit = (type, values = {}) => postMessage({ type, ...values })

async function readAsset(name) {
  const response = await fetch(new URL(name, import.meta.url))
  if (!response.ok) throw new Error(`Unable to load ${name}.`)
  return new Uint8Array(await response.arrayBuffer())
}

try {
  emit('status', { text: 'Loading the ARM64 executable…' })
  const [monitor, sample] = await Promise.all([readAsset('monitor.bin'), readAsset('sample.macho')])
  const { image, base, limit, entry, minimum } = loadMachO(sample)
  const launch = new Uint8Array(24)
  const view = new DataView(launch.buffer)
  for (const [index, value] of [entry, base, limit].entries()) {
    view.setBigUint64(8 * index, BigInt(value), true)
  }
  emit('metadata', { minimum, entry: `0x${entry.toString(16)}` })
  emit('status', { text: 'Starting QEMU in WebAssembly…' })
  const { default: createMachine } = await import(runtime.href)
  let finished = false
  const machine = await createMachine({
    noInitialRun: true,
    mainScriptUrlOrBlob: runtime.href,
    locateFile: name => new URL(name, runtime).href,
    preRun: [module => {
      module.FS.writeFile('/monitor.bin', monitor)
      module.FS.writeFile('/image.bin', image)
      module.FS.writeFile('/launch.bin', launch)
    }],
    print(text) {
      const exit = /^SIMULATOR_EXIT (\d{3})$/.exec(text.trim())
      if (exit) {
        finished = true
        emit('exit', { code: Number(exit[1]) })
      } else if (text.trim()) {
        emit('output', { text })
      }
    },
    printErr(text) { if (text.trim()) emit('diagnostic', { text }) },
    onAbort(reason) { if (!finished) emit('error', { text: String(reason) }) },
    onExit(code) { if (!finished) emit('error', { text: `QEMU exited before the guest reported a result (${code}).` }) },
  })
  machine.callMain([
    '-nodefaults', '-M', 'virt', '-cpu', 'cortex-a53', '-smp', '1', '-m', '128M', '-accel', 'tcg,thread=single',
    '-kernel', '/monitor.bin', '-device', 'loader,file=/launch.bin,addr=0x40090000,force-raw=on',
    '-device', `loader,file=/image.bin,addr=0x${base.toString(16)},force-raw=on`,
    '-display', 'none', '-serial', 'stdio', '-monitor', 'none',
  ])
} catch (error) {
  emit('error', { text: error.message })
}
