// Can the guest overlay patch kwbox's hardcoded msize before /runtime mounts?
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createKernelOn } from '../public/unkernel/_chunks/core.mjs'
import { nodeFs, nodePlatform } from '../public/unkernel/_chunks/node.mjs'

const work = process.env.PROBE_WORK || '/tmp/kwbox-probe'
fs.mkdirSync(work, { recursive: true })
const platform = nodePlatform(pathToFileURL(path.resolve('public/unkernel/unkernel.wasm')))
const vm = await createKernelOn(platform, {
  distro: path.resolve('public/unkernel/debian.erofs'),
  memoryMiB: 1024,
  cpus: 1,
  mounts: { '/work': nodeFs(work) },
})
vm.onOutput(() => {})
const script = [
  'set -x',
  'cp /usr/bin/kwbox /usr/bin/kwbox.orig && echo COPY_OK || echo COPY_FAIL',
  'off=$(grep -abo "msize=131072" /usr/bin/kwbox | head -1 | cut -d: -f1)',
  'echo off=$off',
  'printf 999999 | dd of=/usr/bin/kwbox bs=1 seek=$((off+6)) conv=notrunc 2>&1 || echo DD_FAIL',
  'grep -ao "msize=[0-9]*" /usr/bin/kwbox | head -3',
  'cp /usr/bin/kwbox /work/kwbox && chmod 755 /work/kwbox && echo WORK_COPY_OK || echo WORK_COPY_FAIL',
].join('\n')
const out = await vm.exec('/bin/sh', ['-c', script])
console.log(out.stdout)
console.log(out.stderr)
process.exit(0)
