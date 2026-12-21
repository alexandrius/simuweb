import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

export function routeSimulatorTestRuntime(route, pathname, runtime) {
  if (!runtime) return
  const prefix = '/simulator-x86-qemu/qemu-system-x86_64'
  if (pathname === prefix + '.wasm') {
    return route.fulfill({ path: runtime + '.wasm', contentType: 'application/wasm' })
  }
  if (pathname === prefix + '.mjs') {
    return readFile(runtime, 'utf8').then(source => {
      const anchor = 'new URL("qemu-system-x86_64",import.meta.url)'
      assert(source.includes(anchor), 'Unexpected QEMU pthread worker URL')
      const body = source.replace(anchor,
        '(Module["simuwebPthreadWorkerUrl"] || new URL("qemu-system-x86_64.mjs",import.meta.url))')
      return route.fulfill({ body, contentType: 'text/javascript' })
    })
  }
}
