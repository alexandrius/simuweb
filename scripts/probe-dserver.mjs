// Which darlingserver binary runs, without launchd/SpringBoard in the way?
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createKernelOn } from '../public/unkernel/_chunks/core.mjs'
import { nodeFs, nodePlatform } from '../public/unkernel/_chunks/node.mjs'

const runtime = process.env.SIMUWEB_RUNTIME_ROOT
const work = path.resolve('.simuweb-x86/unkernel')
const cacheImg = path.resolve('.simuweb-x86/unkernel/cache.img')
const platform = nodePlatform(pathToFileURL(path.resolve('public/unkernel/unkernel.wasm')))
const vm = await createKernelOn(platform, {
  distro: path.resolve('public/unkernel/debian.erofs'),
  memoryMiB: 4096,
  cpus: 1,
  disks: fs.existsSync(cacheImg) ? [{ kind: 'file', path: cacheImg, readOnly: true }] : undefined,
  mounts: {
    '/work': nodeFs(work),
    '/runtime': { fs: nodeFs(runtime), readOnly: true },
  },
})
vm.onOutput(() => {})
const script = [
  'set -x',
  'sudo -n rm -rf /root/.darling',
  'sudo -n mkdir -p /opt',
  'sudo -n ln -sfn /work/darling-x86sim /opt/darling-x86sim',
  'sudo -n /opt/darling-x86sim/bin/darling shell /bin/sleep 30 > /tmp/ds.log 2>&1 &',
  'sleep 6',
  'for p in $(pgrep darlingserver); do echo "pid=$p exe=$(sudo -n readlink /proc/$p/exe)"; sudo -n md5sum /proc/$p/exe /work/darling-x86sim/bin/darlingserver; done',
  'tail -5 /tmp/ds.log',
].join('\n')
const out = await vm.exec('/bin/sh', ['-c', script])
console.log(out.stdout)
console.log(out.stderr)
process.exit(0)
