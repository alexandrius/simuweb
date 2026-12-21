// Quick guest probe: does kwbox's 9p mount accept an msize / extra mount args?
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createKernelOn } from '../public/unkernel/_chunks/core.mjs'
import { nodePlatform } from '../public/unkernel/_chunks/node.mjs'

const platform = nodePlatform(pathToFileURL(path.resolve('public/unkernel/unkernel.wasm')))
const vm = await createKernelOn(platform, {
  distro: path.resolve('public/unkernel/debian.erofs'),
  memoryMiB: 1024,
  cpus: 1,
})
vm.onOutput(() => {})
const script = [
  'set -x',
  'ls -l /usr/bin/kwbox',
  '/usr/bin/kwbox --help 2>&1 | head -30',
  '/usr/bin/kwbox 9p --help 2>&1 | head -30',
  'for s in msize trans cache 9p; do echo "== $s"; grep -aoE ".{0,40}$s.{0,60}" /usr/bin/kwbox | head -8; done',
].join('\n')
const out = await vm.exec('/bin/sh', ['-c', script])
console.log(out.stdout)
console.log(out.stderr)
process.exit(0)
