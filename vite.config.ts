import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { createRoots, handleFsRequest } from './scripts/browser-fs-core.mjs'

// SharedArrayBuffer (used by QEMU's threaded TCG) requires a cross-origin
// isolated page. These headers do that in dev and preview; production hosts
// must send the same pair (see docs/DEPLOYMENT.md).
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

function browserFsPlugin(): Plugin {
  const install = (server: { middlewares: { use: (fn: (req: any, res: any, next: () => void) => void) => void } }) => {
    const roots = createRoots({
      workRoot: decodeURIComponent(new URL('.simuweb-x86/unkernel', import.meta.url).pathname),
      runtimeRoot: (globalThis as any).process?.env?.SIMUWEB_RUNTIME_ROOT,
    })
    server.middlewares.use((req, res, next) => {
      if (req.url && req.url.startsWith('/fs/')) {
        void handleFsRequest(req, res, roots)
        return
      }
      next()
    })
    if (!roots.runtime) {
      console.warn('[simuweb] SIMUWEB_RUNTIME_ROOT is not set; the Browser Runtime view will report 503')
    }
  }
  return { name: 'simuweb-browser-fs', configureServer: install, configurePreviewServer: install }
}

export default defineConfig({
  plugins: [react(), browserFsPlugin()],
  optimizeDeps: {
    // The repo vendors the whole Emscripten and QEMU trees. Only the app entry
    // should be scanned; otherwise Vite follows their test HTML and fails on
    // missing fixtures such as loader.mjs.
    entries: ['index.html'],
  },
  server: {
    headers: isolationHeaders,
    hmr: false,
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**', '**/.simuweb-x86/**'],
    },
    watch: {
      ignored: [
        '**/.simuweb-x86/**',
        '**/port/emsdk*/**',
        '**/port/qemu-wasm/**',
        '**/dist/**',
        '**/artifacts/**',
      ],
    },
  },
  preview: { headers: isolationHeaders },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
  },
})
