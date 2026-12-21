import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createKernelOn } from '../public/unkernel/_chunks/core.mjs'
import { nodePlatform } from '../public/unkernel/_chunks/node.mjs'
const vm = await createKernelOn(nodePlatform(pathToFileURL(path.resolve('public/unkernel/unkernel.wasm'))), {
  distro: path.resolve('public/unkernel/debian.erofs'), memoryMiB: 2048, cpus: 1,
})
vm.onOutput(() => {})
const out = await vm.exec('/bin/sh', ['-c', [
  'for p in /dev/shm /run /var/tmp /dev; do printf "%s: " "$p"; ls -ld "$p" 2>&1 | head -1; done',
  'for d in /dev/shm /run /var/tmp; do touch "$d/simuweb-probe" 2>/dev/null && echo "$d write-ok" && rm -f "$d/simuweb-probe" || echo "$d write-fail"; done',
  'findmnt -T /dev/shm -o TARGET,FSTYPE,OPTIONS -n 2>&1',
].join('\n')])
console.log(out.stdout); console.log(out.stderr); process.exit(0)
