// Attach a private port when Emscripten loads its shared runtime into a worker.
export function routeJitPeerModules(NativeWorker, onError) {
  const ports = new WeakMap()
  const active = new Set()

  return class extends NativeWorker {
    constructor(url, options) {
      super(url, options)
      if (options?.name === 'em-pthread') ports.set(this, null)
    }

    postMessage(data, transfer) {
      if (ports.get(this) !== null || !data?.wasmMemory || !data.wasmModule) {
        super.postMessage(data, transfer)
        return
      }

      const { port1, port2 } = new MessageChannel()
      ports.set(this, port1)
      port1.onmessage = ({ data: message }) => {
        if (message === 'ready') {
          active.add(port1)
        } else if (active.has(port1) && Array.isArray(message)) {
          for (const receiver of active) {
            if (receiver === port1) continue
            try { receiver.postMessage(message) }
            catch (error) { onError(error) }
          }
        }
      }
      port1.onmessageerror = onError
      const transferables = Array.isArray(transfer) ? transfer : transfer?.transfer ?? []
      try {
        super.postMessage({ ...data, simuwebModulePort: port2 }, [...transferables, port2])
      } catch (error) {
        port1.close()
        port2.close()
        ports.delete(this)
        onError(error)
        super.postMessage(data, transfer)
      }
    }

    terminate() {
      const port = ports.get(this)
      active.delete(port)
      port?.close()
      ports.delete(this)
      super.terminate()
    }
  }
}
