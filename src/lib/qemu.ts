import type { Terminal } from '@xterm/xterm'
import { openpty } from 'xterm-pty'

export type QemuPhase = 'cold' | 'loading' | 'starting' | 'running' | 'error'
export type EventTone = 'info' | 'ok' | 'warn' | 'error'

export interface QemuEventInput {
  label: string
  tone?: EventTone
}

export interface QemuHandlers {
  onPhase: (phase: QemuPhase, detail: string) => void
  onProgress: (fraction: number | null) => void
  onEvent: (event: QemuEventInput) => void
  onFirstOutput: (elapsedMs: number) => void
  onShellReady: (elapsedMs: number) => void
  onError: (message: string) => void
}

interface PtySlave {
  readonly readable: boolean
  readonly writable: boolean
  read(length?: number): number[]
  write(arg: string | number[]): void
  ioctl(req: 'TCGETS' | 'TCSETS' | 'TIOCGWINSZ', arg?: unknown): unknown
  onReadable: (listener: () => void) => { dispose: () => void }
  onWritable: (listener: () => void) => { dispose: () => void }
  onSignal: (listener: (signal: string) => void) => { dispose: () => void }
}

interface QemuModule {
  arguments: string[]
  locateFile: (path: string, prefix: string) => string
  mainScriptUrlOrBlob: string
  pty: PtySlave
  print: (text: string) => void
  printErr: (text: string) => void
  setStatus: (text: string) => void
  onAbort?: (what: string) => void
  TTY?: {
    stream_ops: {
      poll: (stream: unknown, timeout: number) => number
    }
  }
  ready?: Promise<unknown>
  [key: string]: unknown
}

declare global {
  interface Window {
    Module?: QemuModule
  }
}

const BASE = import.meta.env.BASE_URL
const QEMU_DIR = `${BASE}qemu/`

/**
 * The guest shipped with this build is the one from ktock/qemu-wasm-demo:
 * a BusyBox/Buildroot AArch64 userland on a Raspberry Pi 3B+ machine.
 * The raspi3ap machine requires exactly 512 MiB of guest RAM.
 *
 * These arguments are intentionally kept in one place: when the t8030
 * machine is added to the WASM build, swap the machine/kernel/disk block
 * for the iOS image (see docs/IOS_ROADMAP.md).
 */
const QEMU_ARGS = [
  '-nic', 'none',
  '-M', 'raspi3ap',
  '-nographic',
  '-m', '512M',
  '-accel', 'tcg,tb-size=500',
  '-smp', '4',
  '-dtb', '/pack/bcm2710-rpi-3-b-plus.dtb',
  '-kernel', '/pack/kernel8.img',
  '-drive', 'file=/pack/rootfs.bin,format=raw,if=sd',
  '-append',
  'earlycon=pl011,0x3f201000 console=ttyAMA0,115200 loglevel=6 ' +
    'initcall_blacklist=bcm2835_pm_driver_init root=/dev/mmcblk0 rootfstype=ext4 ' +
    'rootwait no_console_suspend',
]

let sessionClaimed = false

export class IsolationError extends Error {
  constructor() {
    super(
      'Cross-origin isolation is required for QEMU/WASM (SharedArrayBuffer + WebAssembly threads).',
    )
    this.name = 'IsolationError'
  }
}

export function wasmThreadsSupported(): boolean {
  try {
    if (typeof SharedArrayBuffer === 'undefined') return false
    // eslint-disable-next-line no-new
    new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
    return true
  } catch {
    return false
  }
}

/**
 * Boots QEMU inside the page. Returns a teardown function.
 *
 * QEMU's main() is compiled with PROXY_TO_PTHREAD: the TCG vCPUs live in a
 * Web Worker, while the UI thread owns the TTY. xterm-pty bridges those two
 * worlds, which is why `Module.pty` has to exist before the runtime starts.
 */
export async function bootQemu(term: Terminal, handlers: QemuHandlers): Promise<() => void> {
  if (sessionClaimed) {
    throw new Error('A QEMU session already exists in this page. Reload the page to reboot.')
  }
  sessionClaimed = true

  if (!window.crossOriginIsolated || !wasmThreadsSupported()) {
    sessionClaimed = false
    throw new IsolationError()
  }

  const { master, slave } = openpty()
  term.loadAddon(master)

  const startedAt = performance.now()
  let firstOutput = false
  let shellReady = false
  let autoEntered = false
  let scanBuffer = ''
  let stopped = false
  let slowBootNotice: ReturnType<typeof setTimeout> | undefined

  const emitFirstOutput = () => {
    if (firstOutput) return
    firstOutput = true
    handlers.onFirstOutput(performance.now() - startedAt)
    handlers.onPhase('running', 'Guest console attached')
    handlers.onProgress(1)
    handlers.onEvent({ label: 'Serial console attached', tone: 'ok' })
  }

  const emitShellReady = () => {
    if (shellReady) return
    shellReady = true
    handlers.onShellReady(performance.now() - startedAt)
    handlers.onPhase('running', 'Interactive shell')
    handlers.onEvent({ label: 'Shell ready', tone: 'ok' })
  }

  const scan = (chunk: string) => {
    scanBuffer = (scanBuffer + chunk).slice(-8000)
    emitFirstOutput()

    if (!autoEntered && /Please press Enter to activate this console/i.test(scanBuffer)) {
      autoEntered = true
      handlers.onEvent({ label: 'Console waiting · sending Enter', tone: 'info' })
      window.setTimeout(() => {
        if (stopped) return
        term.focus()
        term.input('\r')
      }, 150)
    }

    if (!autoEntered && /login:\s*$/m.test(scanBuffer)) {
      autoEntered = true
      handlers.onEvent({ label: 'Login prompt · using root', tone: 'info' })
      window.setTimeout(() => {
        if (stopped) return
        term.input('root\r')
      }, 150)
    }

    if (/(?:^|\n)[^\n]{0,40}[#$]\s*$/m.test(scanBuffer)) {
      emitShellReady()
    }

    if (/Kernel panic/i.test(scanBuffer)) {
      handlers.onEvent({ label: 'Kernel panic detected', tone: 'error' })
    }
  }

  // xterm's write() is the single point every serial byte passes through.
  const originalWrite = term.write.bind(term)
  term.write = (data, callback) => {
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
    const plain = text
      .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\r/g, '\n')
    scan(plain)
    return originalWrite(data, callback)
  }

  const onWindowError = (event: ErrorEvent) => {
    if (stopped) return
    const message = event.message || 'Unknown worker error'
    if (/worker sent an error|not a function|RuntimeError|abort/i.test(message)) {
      handlers.onError(message)
    }
  }
  window.addEventListener('error', onWindowError)

  handlers.onPhase('loading', 'Fetching QEMU core…')
  handlers.onEvent({ label: 'Session created', tone: 'info' })

  const moduleObject: QemuModule = {
    arguments: QEMU_ARGS,
    locateFile: (path) => `${QEMU_DIR}${path}`,
    mainScriptUrlOrBlob: new URL(`${QEMU_DIR}out.js`, window.location.href).href,
    pty: slave,
    print: (text) => {
      if (text.trim()) console.debug('[qemu]', text)
    },
    printErr: (text) => {
      if (text.trim()) console.debug('[qemu:err]', text)
    },
    setStatus: (text) => {
      if (!text) return
      const download = text.match(/Downloading data\.\.\.\s*\((\d+)\/(\d+)\)/)
      if (download) {
        const loaded = Number(download[1])
        const total = Number(download[2])
        handlers.onProgress(total > 0 ? loaded / total : null)
        handlers.onPhase(
          'loading',
          `Guest image · ${formatMiB(loaded)} / ${formatMiB(total)}`,
        )
        return
      }
      if (/Downloading data/i.test(text)) {
        handlers.onProgress(null)
        handlers.onPhase('loading', 'Downloading guest image…')
        return
      }
      if (/Running\.\.\./i.test(text)) {
        handlers.onPhase('starting', 'Starting AArch64 guest…')
        handlers.onProgress(1)
        handlers.onEvent({ label: 'QEMU runtime started', tone: 'info' })
      }
    },
    onAbort: (what) => {
      handlers.onError(`QEMU aborted: ${what}`)
    },
  }

  window.Module = moduleObject

  // load.js is a classic Emscripten data-file loader. It must run before the
  // ES-module runtime, and it mutates the global Module object.
  await new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = `${QEMU_DIR}load.js`
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('Failed to load QEMU data-file loader'))
    document.head.appendChild(script)
  })

  handlers.onPhase('loading', 'Compiling WebAssembly…')
  handlers.onEvent({ label: 'WASM module loading', tone: 'info' })

  slowBootNotice = window.setTimeout(() => {
    if (!firstOutput && !stopped) {
      handlers.onEvent({
        label: 'No serial output yet — first boot can take a while',
        tone: 'warn',
      })
    }
  }, 90_000)

  const moduleUrl = new URL(`${QEMU_DIR}out.js`, window.location.href).href
  const qemu = (await import(/* @vite-ignore */ moduleUrl)) as {
    default: (module: QemuModule) => Promise<unknown>
  }

  try {
    await qemu.default(moduleObject)
  } catch (error) {
    handlers.onError(error instanceof Error ? error.message : String(error))
    throw error
  }

  // xterm-pty needs the TTY poll hook patched once the runtime is alive.
  // Without it Emscripten busy-waits for input while the guest console is idle.
  const tty = moduleObject.TTY
  if (tty?.stream_ops?.poll) {
    const originalPoll = tty.stream_ops.poll
    tty.stream_ops.poll = function poll(stream: unknown, timeout: number) {
      if (!moduleObject.pty.readable) {
        // No keystrokes are pending: report POLLOUT while the pty can still
        // accept output, so the guest's writes drain instead of blocking.
        return moduleObject.pty.writable ? 4 /* POLLOUT */ : 0
      }
      return originalPoll.call(this, stream, timeout)
    }
  }

  return () => {
    stopped = true
    window.clearTimeout(slowBootNotice)
    window.removeEventListener('error', onWindowError)
    term.write = originalWrite
    master.dispose()
  }
}

function formatMiB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
