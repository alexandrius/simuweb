// Verify the guest sees the patched cache bytes at both runtime paths.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createKernelOn } from '../public/unkernel/_chunks/core.mjs'
import { nodeFs, nodePlatform } from '../public/unkernel/_chunks/node.mjs'

const runtime = process.env.SIMUWEB_RUNTIME_ROOT
const work = path.resolve('.simuweb-x86/unkernel')
const cacheImg = path.resolve('.simuweb-x86/unkernel/cache.img')
const vm = await createKernelOn(nodePlatform(pathToFileURL(path.resolve('public/unkernel/unkernel.wasm'))), {
  distro: path.resolve('public/unkernel/debian.erofs'),
  memoryMiB: 2048,
  cpus: 1,
  disks: [{ kind: 'file', path: cacheImg, readOnly: true }],
  mounts: {
    '/work': nodeFs(work),
    '/runtime': { fs: nodeFs(runtime), readOnly: true },
  },
})
vm.onOutput(() => {})
const off = 0x1e675f1f0 - 0x1c0000000
const script = [
  'set -x',
  'command -v nsenter; command -v mount; command -v busybox',
  'sudo -n mkdir -p /mnt/simcache',
  'sudo -n mount -t ext4 -o ro /dev/wdb /mnt/simcache',
  'sudo -n mount --bind /mnt/simcache /runtime/System/Library/Caches/com.apple.dyld',
  'sudo -n findmnt -T /runtime/System/Library/Caches/com.apple.dyld',
  'sudo -n dd if=/runtime/System/Library/Caches/com.apple.dyld/dyld_sim_shared_cache_arm64 bs=1 skip=' + off + ' count=4 2>/dev/null | od -An -tx4',
  'ls -ld /Volumes/SystemRoot /Volumes/SystemRoot/runtime 2>&1',
  'sudo -n dd if=/Volumes/SystemRoot/runtime/System/Library/Caches/com.apple.dyld/dyld_sim_shared_cache_arm64 bs=1 skip=' + off + ' count=4 2>/dev/null | od -An -tx4',
  'sudo -n rm -rf /root/.darling',
  'sudo -n mkdir -p /opt',
  'sudo -n ln -sfn /work/darling-x86sim /opt/darling-x86sim',
  'sudo -n /opt/darling-x86sim/bin/darling shell /bin/sh -c "dd if=/Volumes/SystemRoot/runtime/System/Library/Caches/com.apple.dyld/dyld_sim_shared_cache_arm64 bs=1 skip=' + off + ' count=4 of=/Volumes/SystemRoot/work/cachetest.bin 2>/dev/null"',
  'od -An -tx4 /work/cachetest.bin 2>&1',
  'rm -f /work/cachetest.bin',
].join('\n')
const out = await vm.exec('/bin/sh', ['-c', script])
console.log(out.stdout)
console.log(out.stderr)
process.exit(0)
