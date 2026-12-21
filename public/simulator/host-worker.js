import { mountLocalDisks } from '../ios/local-disk.js'

const directory = new URL('../simulator-x86-qemu/', import.meta.url)
const runtime = new URL('qemu-system-x86_64.mjs', directory)
const romNames = ['bios-256k.bin', 'vgabios-stdvga.bin', 'kvmvapic.bin', 'linuxboot_dma.bin', 'efi-virtio.rom']
const emit = (type, text) => postMessage({ type, text: String(text) })

self.onmessage = async ({ data }) => {
  self.onmessage = null
  try {
    const { disk, ram, cpus, snapshot, ethernet, ethernetAfterDisk, paced } = data
    if (!(disk instanceof File) || !disk.size) throw new Error('Choose a Linux disk image.')
    if (![1024, 2048, 4096, 6144, 8192].includes(ram) || ![1, 2, 4].includes(cpus)) throw new Error('Invalid virtual machine settings.')
    emit('status', 'Loading the x86-64 WebAssembly runtime…')
    const [script, roms] = await Promise.all([
      fetch(runtime.href).then(async response => {
        if (!response.ok) throw new Error('Unable to load the x86-64 WebAssembly worker.')
        return new Blob([await response.arrayBuffer()], { type: 'text/javascript' })
      }),
      Promise.all(romNames.map(async name => {
        const response = await fetch(new URL(`bios/${name}`, directory))
        if (!response.ok) throw new Error(`Unable to load PC firmware ${name}.`)
        return [name, new Uint8Array(await response.arrayBuffer())]
      })),
    ])
    // QEMU can allocate more pthread workers after the guest starts.
    const pthreadWorkerUrl = URL.createObjectURL(script)
    const { default: create } = await import(pthreadWorkerUrl)
    const qcow = new Uint8Array(await disk.slice(0, 4).arrayBuffer())
    const diskFormat = qcow[0] === 0x51 && qcow[1] === 0x46 && qcow[2] === 0x49 && qcow[3] === 0xfb ? 'qcow2' : 'raw'
    if (snapshot && diskFormat !== 'qcow2') throw new Error('A SimuWeb snapshot requires a QCOW2 disk.')
    const module = await create({
      noInitialRun: true,
      simuwebPthreadWorkerUrl: pthreadWorkerUrl,
      locateFile: name => new URL(name, directory).href,
      print: text => emit('serial', text),
      printErr: text => {
        emit('diagnostic', text)
        if (snapshot && ethernet && /Unknown ramblock "[^"\n]+\/virtio-net-pci\.rom"/i.test(text)) {
          emit('retry-network-order', '')
        }
        if (snapshot && /while loading VM state|snapshot.*(?:not found|does not exist)/i.test(text)) {
          emit('error', 'The saved VM state could not be loaded. Check the machine settings and serial log.')
        }
      },
      onAbort: reason => emit('error', reason),
      onExit: code => emit('exit', code),
      preRun: [instance => {
        instance.ENV.SIMUWEB_DISPLAY = '1'
        if (snapshot === 'simuweb-multicore') {
          // This budget is shared by the four active guest CPUs.
          instance.ENV.SIMUWEB_WASM_JIT_CACHE_LIMIT = '60000'
          instance.ENV.SIMUWEB_WASM_JIT_EVICT_DIVISOR = '16'
        }
        instance.FS.mkdir('/bios')
        for (const [name, rom] of roms) instance.FS.writeFile(`/bios/${name}`, rom)
        mountLocalDisks(instance, [{ name: 'linux-disk', file: disk }], { cacheBytes: 64 * 1024 * 1024 })
      }],
    })
    postMessage({ type: 'screen', memory: module.simuwebMemory, state: Number(module._simuweb_display_state()), touch: Number(module._simuweb_touch_state()) })
    emit('status', snapshot ? 'Resuming the SimuWeb snapshot in WebAssembly…' : 'Booting the Linux guest in WebAssembly…')
    const network = ethernetAfterDisk
      ? ['-netdev', 'hubport,id=simuweb-net,hubid=0', '-device', 'virtio-net-pci,netdev=simuweb-net']
      : ['-nic', ethernet ? 'hubport,hubid=0,model=virtio-net-pci' : 'none']
    const acceleration = paced
      ? ['-accel', 'tcg,thread=single', '-icount', 'shift=3,sleep=off']
      : ['-accel', `tcg,thread=${cpus > 1 ? 'multi' : 'single'}`]
    module.callMain([
      '-L', '/bios', '-M', 'pc', ...acceleration, '-cpu', 'max', '-smp', String(cpus), '-m', `${ram}M`,
      '-drive', `if=none,file=/firmware/linux-disk,format=${diskFormat},id=os,file.locking=off,aio=threads`,
      '-device', 'virtio-blk-pci,drive=os', '-boot', 'order=c',
      ...network,
      '-vga', 'std', '-device', 'qemu-xhci,id=xhci', '-device', 'usb-tablet,bus=xhci.0',
      '-display', 'none', '-serial', 'stdio', '-monitor', 'none', '-no-reboot',
      ...(snapshot ? ['-loadvm', snapshot] : []),
    ])
  } catch (error) {
    emit('error', error.message)
  }
}
