// Start launchd/SpringBoard briefly, then read darlingserver's TBI diagnostics.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createKernelOn } from '../public/unkernel/_chunks/core.mjs'
import { nodeFs, nodePlatform } from '../public/unkernel/_chunks/node.mjs'

const runtime = process.env.SIMUWEB_RUNTIME_ROOT
const work = process.env.PROBE_WORK ? path.resolve(process.env.PROBE_WORK) : path.resolve('.simuweb-x86/unkernel')
const cacheImg = path.resolve('.simuweb-x86/unkernel/cache.img')
const vm = await createKernelOn(nodePlatform(pathToFileURL(path.resolve('public/unkernel/unkernel.wasm'))), {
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
  'sudo -n mkdir -p /mnt/simcache',
  'sudo -n mount -t ext4 -o ro /dev/wdb /mnt/simcache',
  'sudo -n mount --bind /mnt/simcache /runtime/System/Library/Caches/com.apple.dyld',
  'sudo -n env DSERVER_KEEP_STDIO=1 /opt/darling-x86sim/bin/darling shell /bin/bash /Volumes/SystemRoot/work/run-launchd-boot.sh > /work/probe-tbi-console.log 2>&1 &',
  'sleep 60',
  'echo ===PS===',
  'ps -eo pid,ppid,stat,pcpu,comm,args | grep -E "SpringBoard|backboardd|launchd|mldr|xpcproxy" | grep -v grep | cut -c1-180',
  'echo ===TBI===',
  'sudo -n grep -aE "TBI|DS-ENTER|signal 11" /root/.darling/private/var/log/dserver.log 2>&1 | tail -80',
  'echo ===DSERVER_BIN===',
  'for p in $(sudo -n pgrep darlingserver); do echo "pid=$p exe=$(sudo -n readlink /proc/$p/exe)"; sudo -n md5sum /proc/$p/exe; done',
].join('\n')
const out = await vm.exec('/bin/sh', ['-c', script])
console.log(out.stdout)
console.log(out.stderr)
process.exit(0)
