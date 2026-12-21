import { mountLocalDisks } from './local-disk.js'
import { routeJitPeerModules } from './jit-peer-transport.js'

self.onmessage = async ({ data }) => {
  if (data.type !== 'boot') return
  self.onmessage = null
  const emit = (type, text) => postMessage({ type, text: text?.stack || String(text) })
  self.addEventListener('error', (event) => emit('error', event.error?.stack || event.message))
  try {
    let runtime = '../ios-qemu/'
    if (data.memory64 && data.touch64) {
      const version = data.touchVersion
      runtime = Number.isInteger(version) && version >= 2 && version <= 20
        ? `../ios-qemu64-touch-v${version}-cached/`
        : '../ios-qemu64-touch-cached/'
    } else if (data.memory64) {
      runtime = data.fast64 ? '../ios-qemu64-fast-cached/'
        : data.diagnostic64 ? '../ios-qemu64-diagnostic/'
        : data.cached64 ? '../ios-qemu64-cached/'
        : data.perf64 ? '../ios-qemu64-perf/'
        : data.jit64 ? '../ios-qemu64-jit/'
        : '../ios-qemu64/'
    }
    const shareModules = data.jitShare === 'on'
    if (shareModules) {
      self.Worker = routeJitPeerModules(self.Worker, error => emit('diagnostic', `JIT peer transport: ${error.message || error.type}`))
    }
    const { default: createQemu } = await import(new URL(`${runtime}qemu-system-aarch64.mjs`, import.meta.url).href)
    const module = await createQemu({
      noInitialRun: true,
      mainScriptUrlOrBlob: new URL(`${runtime}qemu-system-aarch64.mjs`, import.meta.url).href,
      locateFile: (name) => new URL(`${runtime}${name}`, import.meta.url).href,
      print: (text) => emit('serial', text),
      printErr: (text) => emit('diagnostic', text),
      onAbort: (text) => emit('error', String(text)),
      onExit: (code) => emit('error', `QEMU exited with status ${code}`),
      preRun: [(mod) => {
        Object.assign(mod.ENV, {
          T8030_DISPLAY: '1', SIMUWEB_DISPLAY: '1', KPF_SKIP_DISPLAY_PIPELINE: '0',
          KPF_EMULATED_PANEL: '1', KPF_AKS_UNAVAILABLE: '1',
          KPF_SKIP_ROOT_HASH_PANIC: '1', KPF_SKIP_S8000AES_REGISTER_PANIC: '1',
          KPF_FIX_DEBUGGER_PAC: '1', KPF_STRIP_PAC: '1', APPLE_WDT_NO_IRQ: '1',
          ...(data.touch64 ? { T8030_TOUCH: '1' } : {}),
          ...(data.touchVersion >= 2 ? { T8030_TOUCH_PROFILE: 'C1FC2,3' } : {}),
          ...(data.touchVersion >= 3 ? { T8030_TOUCH_LEGACY: '1' } : {}),
          ...(data.touchVersion >= 4 ? { T8030_TOUCH_MODERN: '1' } : {}),
          ...(data.traceTouch ? { SIMUWEB_TRACE_TOUCH: '1' } : {}),
          ...(data.traceNvme ? { SIMUWEB_TRACE_NVME: '1' } : {}),
          ...(data.traceJit ? { SIMUWEB_WASM_JIT_CACHE_TRACE: '1' } : {}),
          ...(data.jitProfile ? { SIMUWEB_WASM_JIT_PROFILE: '1' } : {}),
          ...(data.jitOverlap ? { SIMUWEB_WASM_JIT_OVERLAP: '1' } : {}),
          ...(data.jitShare ? { SIMUWEB_WASM_SHARE_YIELD: '1' } : {}),
          ...(shareModules ? { SIMUWEB_WASM_PEER_SHARING: '1' } : {}),
          ...(data.interpreter ? { SIMUWEB_WASM_JIT: '0' } : {}),
          ...(data.extendedNvmeTimeout ? { T8030_EXTENDED_NVME_TIMEOUT: '1' } : {}),
          ...(data.jitThreshold ? { SIMUWEB_WASM_JIT_THRESHOLD: String(data.jitThreshold) } : {}),
          ...(data.jitLru !== null && data.jitLru !== undefined ? { SIMUWEB_WASM_JIT_LRU: String(data.jitLru) } : {}),
          ...(data.jitEvictDivisor != null ? { SIMUWEB_WASM_JIT_EVICT_DIVISOR: String(data.jitEvictDivisor) } : {}),
          ...(data.fast64 ? { SIMUWEB_WASM_JIT_CACHE_LIMIT: '60000' } : {}),
        })
        mountLocalDisks(mod, data.files, {cacheBytes:data.diskCacheMiB ? data.diskCacheMiB * 1024 * 1024 : 0})
      }],
    })
    if (data.diskCacheMiB) setInterval(() => {
      const cache = module.simuwebDiskCache
      emit('diagnostic', `IOS-DISK-CACHE ${JSON.stringify({...cache.stats,bytes:cache.bytes})}`)
    }, 60000)
    const vsyncState = module._simuweb_display_vsync_rate ? Number(module._simuweb_display_vsync_rate()) : 0
    const cacheState = module._simuweb_wasm_cache_state ? Number(module._simuweb_wasm_cache_state()) : 0
    const globalCacheState = module._simuweb_wasm_global_cache_limit_state ? Number(module._simuweb_wasm_global_cache_limit_state()) : 0
    if (data.globalCache && !globalCacheState) throw Error('This runtime does not support changing the shared code-cache budget.')
    if (globalCacheState) Atomics.store(new Uint32Array(module.simuwebMemory.buffer, globalCacheState, 1), 0, data.globalCache || 0)
    const displayHz = data.displayHz || 60
    if (displayHz !== 60 && !vsyncState) throw Error('This runtime does not support changing display refresh rate.')
    if (vsyncState) Atomics.store(new Uint32Array(module.simuwebMemory.buffer, vsyncState, 1), 0, displayHz)
    postMessage({ type: 'memory', memory: module.simuwebMemory, state: Number(module._simuweb_display_state()), traceState: module._simuweb_tb_trace_state ? Number(module._simuweb_tb_trace_state()) : 0, touchState: data.touch64 && module._simuweb_touch_state ? Number(module._simuweb_touch_state()) : 0, vsyncState, cacheState, globalCacheState, pointerBits: data.memory64 ? 64 : 32 })
    const args = [
      '-M', 't8030,trustcache-filename=/firmware/trustcache,root-hash-filename=/firmware/root_hash,kaslr-off=on,boot-mode=exit_recovery',
      '-kernel', '/firmware/kernelcache', '-dtb', '/firmware/DeviceTree',
      '-append', 'debug=0x14e kextlog=0xffff serial=3 allow-root-hash-mismatch=1 launchd_log_serial=1 wdt=-1 -wdt_no_pmu iomfb_vistub=1 iomfb_pcc_disable=1' + (data.touchVersion >= 3 ? ' agm-authentic=0 agm-trusted=0' : ''),
      '-smp', '6', '-m', data.memory64 ? '4096M' : '2048M', '-accel', `tcg,thread=${data.parallel ? 'multi' : 'single'},tb-size=${data.perf64 || data.cached64 || data.diagnostic64 ? 1024 : 128}`,
      '-no-reboot', '-display', 'none', '-serial', 'stdio', '-monitor', 'none',
    ]
    if (data.icount !== null && data.icount !== undefined) args.push('-icount', `shift=${data.icount},sleep=off`)
    for (const id of [1, 2, 3, 4, 6, 7]) {
      const size = id === 1 ? 512 : 4096
      const type = id === 7 ? 8 : id
      args.push('-drive', `file=/firmware/nvme.${id},format=raw,if=none,id=drive.${id},file.locking=off,aio=threads`,
        '-device', `nvme-ns,drive=drive.${id},bus=nvme-bus.0,nsid=${id},nstype=${type},logical_block_size=${size},physical_block_size=${size}`)
    }
    args.push('-drive', 'file=/firmware/nvram,format=raw,if=none,id=nvram,file.locking=off,aio=threads',
      '-device', 'apple-nvram,drive=nvram,bus=nvme-bus.0,nsid=5,nstype=5,id=nvram,logical_block_size=4096,physical_block_size=4096')
    emit('status', 'Starting iPhone12,1 / iOS 26.6.2 in WebAssembly')
    module.callMain(args)
  } catch (error) {
    emit('error', error.stack || String(error))
  }
}
