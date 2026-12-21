// Boot the simulator userspace (launchd_sim, SpringBoard, backboardd) in the
// unkernel Node runtime, without the browser's HTTP 9p hop. This isolates the
// darlingserver/live-display work from browser I/O speed.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createKernelOn } from '../public/unkernel/_chunks/core.mjs'
import { nodeFs, nodePlatform } from '../public/unkernel/_chunks/node.mjs'

const runtime = process.env.SIMUWEB_RUNTIME_ROOT
if (!runtime) {
  console.error('SIMUWEB_RUNTIME_ROOT must point at the iOS 27.2 RuntimeRoot')
  process.exit(2)
}
const work = process.env.LIVE_WORK || path.resolve('.simuweb-x86/unkernel')
const secs = Number(process.env.LIVE_SECS || 600)
const hold = Number(process.env.LIVE_HOLD || 0)
const mem = Number(process.env.LIVE_MEM || 4096)
// Deno's node:worker_threads shim runs the kernel CPU worker as a classic
// worker, so SMP kernels fail there ("Cannot use import statement outside a
// module"). Keep the native/Deno runner single-CPU; use the browser live page
// (module Web Workers) for LIVE_CPUS > 1.
const cpus = Number(process.env.LIVE_CPUS || 1)

const kernel = pathToFileURL(path.resolve('public/unkernel/unkernel.wasm'))
const platform = nodePlatform(kernel)
const cacheImg = process.env.LIVE_CACHE_IMG || path.resolve('.simuweb-x86/unkernel/cache.img')
const disks = fs.existsSync(cacheImg) ? [{ kind: 'file', path: cacheImg, readOnly: process.env.LIVE_CACHE_RW !== '1' }] : undefined

// LIVE_FS_TRACE=1: log failing 9p filesystem operations on container paths.
// The simulator's container-metadata write surfaces as the opaque
// WRITE_METADATA_DICTIONARY error; this shows the underlying host operation,
// path and errno (the 9p server runs in this process).
function traceFs(impl) {
  if (!process.env.LIVE_FS_TRACE) return impl
  const interesting = (p) => typeof p === 'string' && (p.includes('Containers') || p.includes('metadata') || p.includes('ContainerManager'))
  const log = (op, args, e) => {
    if (interesting(args[0]))
      console.error(`FSERR ${op} ${JSON.stringify(args[0])} code=${e?.code ?? ''} errno=${e?.errno ?? ''} ${e?.message ?? e}`)
  }
  const wrapFile = (f, p) => {
    if (!f) return f
    for (const k of ['read', 'write', 'setattr', 'fsync', 'close'])
      if (typeof f[k] === 'function') {
        const orig = f[k].bind(f)
        f[k] = (...a) => { try { const r = orig(...a); if (r?.then) return r.catch(e => { log(k, [p], e); throw e }); return r } catch (e) { log(k, [p], e); throw e } }
      }
    return f
  }
  for (const k of ['getattr', 'readdir', 'readlink', 'open', 'create', 'mkdir', 'symlink', 'remove', 'rename', 'link', 'setattr', 'statfs']) {
    if (typeof impl[k] !== 'function') continue
    const orig = impl[k].bind(impl)
    impl[k] = (...a) => {
      try {
        const r = orig(...a)
        if (r?.then) return r.then(x => (k === 'open' || k === 'create') ? wrapFile(x, a[0]) : x, e => { log(k, a, e); throw e })
        return (k === 'open' || k === 'create') ? wrapFile(r, a[0]) : r
      } catch (e) { log(k, a, e); throw e }
    }
  }
  return impl
}

// Self-heal work-tree files that earlier experiments/cleanups removed.
{
  const seed = path.resolve('.simuweb-x86/unkernel')
  for (const rel of ['kwbox', 'darling-x86sim/bin/darling', 'darling-x86sim/bin/darpath', 'darling-x86sim/bin/darlingserver', 'device-a64/sim.env', 'run-app-simenv.sh', 'run-launchd-boot.sh', 'displaylink.dylib', 'asl-noop.dylib', 'libsimshim.dylib']) {
    const dst = path.join(work, rel)
    if (!fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(path.join(seed, rel), dst)
      try { fs.chmodSync(dst, 0o755) } catch {}
      console.error(`LIVE_NODE healed ${dst}`)
    }
  }
  // The Darling prefix needs the full libexec tree (procfs/shellspawn);
  // earlier pruning left only mldr/vchroot and broke the container setup.
  if (!fs.existsSync(path.join(work, 'darling-x86sim/libexec/darling/usr/libexec/shellspawn'))) {
    fs.rmSync(path.join(work, 'darling-x86sim/libexec'), { recursive: true, force: true })
    fs.cpSync(path.join(seed, 'darling-x86sim/libexec'), path.join(work, 'darling-x86sim/libexec'), { recursive: true, force: true })
    fs.cpSync(path.join(seed, 'darling-x86sim/share'), path.join(work, 'darling-x86sim/share'), { recursive: true, force: true })
    console.error('LIVE_NODE healed darling-x86sim libexec/share')
  }
  // x86sim-payload is the host-side display/HID/network support. Pruning it
  // left an empty SimFramebuffer.framework directory, so backboardd could not
  // create the simfb display at all.
  if (!fs.existsSync(path.join(work, 'x86sim-payload/host/simfb/arm64/SimFramebuffer.framework/SimFramebuffer'))) {
    fs.rmSync(path.join(work, 'x86sim-payload'), { recursive: true, force: true })
    fs.cpSync(path.join(seed, 'x86sim-payload'), path.join(work, 'x86sim-payload'), { recursive: true, force: true })
    console.error('LIVE_NODE healed x86sim-payload')
  }

  // Core launchd jobs (backboardd, containermanagerd, syslogd) and the
  // staged service plists are part of the payload. Earlier pruning removed
  // every file that had not been locally modified, which silently prevented
  // backboardd from starting and left SpringBoard with no display.
  for (const rel of ['device-a64/LaunchDaemons', 'device-a64/LaunchDaemons-staged']) {
    const sdir = path.join(seed, rel)
    const ddir = path.join(work, rel)
    fs.mkdirSync(ddir, { recursive: true })
    for (const name of fs.readdirSync(sdir)) {
      const dst = path.join(ddir, name)
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(path.join(sdir, name), dst)
        console.error(`LIVE_NODE healed ${dst}`)
      }
    }
  }
}

const vm = await createKernelOn(platform, {
  distro: path.resolve('public/unkernel/debian.erofs'),
  memoryMiB: mem,
  cpus,
  disks,
  mounts: {
    '/work': traceFs(nodeFs(work)),
    '/runtime': { fs: (() => {
      const base = nodeFs(runtime)
      const metalOverride = '/System/Library/Frameworks/Metal.framework/Metal'
      const metalFs = nodeFs('/tmp/opencode/metal-host')
      const metalLog = '/tmp/opencode/metal-overlay.log'
      const t0 = Date.now()
      const WINDOW = Number(process.env.LIVE_METAL_OVERLAY_MS || 90000)
      const visible = () => true
      let noteCount = 0
      const note = (op) => {
        if (noteCount++ >= 80) return
        try {
          fs.appendFileSync(metalLog, `${op} t=${Date.now() - t0}ms vis=${visible()}\n`)
        } catch {}
      }
      return {
        ...base,
        async getattr(p) {
          if (p === metalOverride) {
            note('getattr')
            if (visible()) {
              try { return await metalFs.getattr('/Metal') } catch {}
            }
          }
          return base.getattr(p)
        },
        async readdir(p) {
          const out = await base.readdir(p)
          if (p === '/System/Library/Frameworks/Metal.framework') {
            note('readdir')
            if (visible()) {
              try {
                const a = await metalFs.getattr('/Metal')
                if (!out.some((e) => e.name === 'Metal'))
                  out.push({ name: 'Metal', type: a.type, ino: a.ino, dev: a.dev })
              } catch {}
            }
          }
          return out
        },
        open(p, flags) {
          if (p === metalOverride) {
            note('open')
            if (visible()) return metalFs.open('/Metal', flags)
          }
          return base.open(p, flags)
        },
        async readlink(p) {
          if (p === metalOverride) {
            note('readlink')
            if (visible()) return metalFs.readlink('/Metal')
          }
          return base.readlink(p)
        },
      }
    })(), readOnly: true },
  },
})

fs.mkdirSync('artifacts', { recursive: true })
const logPath = process.env.LIVE_LOG || 'artifacts/live-node.log'
const logFile = fs.createWriteStream(logPath)
let text = ''
const dec = new TextDecoder()
vm.onOutput((bytes) => {
  const t = dec.decode(bytes)
  text += t
  logFile.write(t)
  process.stdout.write(t)
})

const started = Date.now()
// LIVE_BOOT_SCRIPT lets the same VM harness run a single UIKit app directly
// (no launchd/SpringBoard); LIVE_APP is handed to that script via app-path.
const bootScript = process.env.LIVE_BOOT_SCRIPT || '/Volumes/SystemRoot/work/run-launchd-boot.sh'
const launchdBoot = bootScript.includes('run-launchd')
if (process.env.LIVE_APP)
  fs.writeFileSync(path.join(work, 'app-path'), process.env.LIVE_APP + '\n')
if (process.env.LIVE_APP_FRAMES)
  fs.writeFileSync(path.join(work, 'app-frames'), process.env.LIVE_APP_FRAMES + '\n')
const consolePath = process.env.LIVE_CONSOLE || '/work/live-console.log'
// libdispatch's _dispatch_ios_simulator_memorypressure_init() opens this path
// (SIMULATOR_MEMORY_WARNINGS). If it is missing, the cold error handler reads
// *__error() through a TSD that is invalid under the shim and faults at
// libdispatch+0x3a87c (fault=0x407), killing SpringBoard and backboardd before
// the display is created. The clean payload ships the file; older work copies
// do not, so create it before boot.
{
  const warn = path.join(work, 'device-a64/data/var/run/memory_warning_simulation')
  if (!fs.existsSync(warn)) {
    fs.mkdirSync(path.dirname(warn), { recursive: true })
    fs.writeFileSync(warn, '')
    console.log(`LIVE_NODE ensured ${warn}`)
  }
}
const dserverLog = process.env.LIVE_DSERVER_LOG
  ? ` DSERVER_LOG_STDERR=1 DSERVER_LOG_LEVEL=${process.env.LIVE_DSERVER_LEVEL || 'Debug'} DSERVER_LOG_CATEGORIES=${process.env.LIVE_DSERVER_LOG}`
  : ''
const dserverFaults = process.env.LIVE_TRACE_FAULTS === '1' ? ' DSERVER_TRACE_FAULTS=1' : ''
const bootCmd = `env DSERVER_KEEP_STDIO=1${dserverLog}${dserverFaults} timeout -s KILL ${secs} /opt/darling-x86sim/bin/darling shell /bin/bash ${bootScript}`
// LIVE_CORE: raise RLIMIT_CORE and point core_pattern at the 9p work export so
// a host-side SIGILL (which the guest crash handler never sees) leaves a core
// with the faulting PC/instruction. The limit must be set in the same root
// shell that execs the job, otherwise sudo/sh resets it to 0.
const coreBoot = process.env.LIVE_CORE
  ? `PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH; ulimit -c unlimited; echo /work/core.%e.%p > /proc/sys/kernel/core_pattern; echo 1 > /proc/sys/kernel/print-fatal-signals; DSERVER_KEEP_STDIO=1${dserverLog}${dserverFaults} exec timeout -s KILL ${secs} /opt/darling-x86sim/bin/darling shell /bin/bash ${bootScript}`
  : ''
const boot = process.env.LIVE_CORE
  ? `sudo -n sh -c '${coreBoot}' > ${consolePath} 2>&1`
  : `sudo -n ${bootCmd} > ${consolePath} 2>&1`
const liveDiag = process.env.LIVE_DIAG ? ' sudo -n sh /work/dump-live-tasks.sh' : ''
// SpringBoard only lives a few seconds before aborting in the current state.
// Poll for it and snapshot /proc + its /dev/shm stderr while it exists.
// LIVE_STAGE_HOT: copy the frameworks SpringBoard loads from the (slow, ~4 MB/s)
// 9p runtime mount into a local tmpfs and bind-mount them back over the originals.
// This removes the page-fault latency for executable framework text while leaving
// the read-only runtime mount in place for everything else.
const stage = process.env.LIVE_STAGE_HOT
  ? [
      'echo ===STAGE-HOT===',
      'for i in $(seq 1 2400); do lp=$(pgrep -f launchd_sim | head -1); [ -n "$lp" ] && break; sleep 0.05; done',
      '[ -n "$lp" ] || exit 0',
      'echo STAGE-HOT-PID=$lp',
      'sudo -n nsenter -t $lp -m -- mkdir -p /mnt/hot',
      'sudo -n nsenter -t $lp -m -- mount -t tmpfs -o size=512m,mode=0755 tmpfs /mnt/hot || echo STAGE-MOUNT-FAIL',
      'if [ -f /work/hot-paths.txt ]; then n=0; while IFS= read -r hp; do',
      '  [ -n "$hp" ] || continue;',
      '  sudo -n nsenter -t $lp -m -- test -f "$hp" || continue;',
      '  d="/mnt/hot$hp";',
      '  sudo -n nsenter -t $lp -m -- mkdir -p "$(dirname "$d")" || continue;',
      '  if sudo -n nsenter -t $lp -m -- cp -f "$hp" "$d"; then',
      '    sudo -n nsenter -t $lp -m -- mount --bind "$d" "$hp" && n=$((n+1));',
      '  fi;',
      'done < /work/hot-paths.txt; echo "STAGED $n"; fi',
      'echo ===STAGE-DONE===',
    ].join('\n')
  : ':'
const gpuStage = process.env.LIVE_STAGE_GPUCOMPILER
  ? [
      'echo ===STAGE-GPUCOMPILER===',
      'GP=/runtime/System/Library/PrivateFrameworks/GPUCompiler.framework/Versions/32023/Libraries',
      'sudo -n mkdir -p /mnt/gpucompiler',
      'sudo -n mount -t tmpfs -o size=384m,mode=0755 tmpfs /mnt/gpucompiler || echo GPU-STAGE-MOUNT-FAIL',
      'if sudo -n cp -a "$GP"/. /mnt/gpucompiler/; then sudo -n mount --bind /mnt/gpucompiler "$GP" && echo GPU-STAGE-OK; else echo GPU-STAGE-COPY-FAIL; fi',
      'sudo -n findmnt -T "$GP" 2>&1 | tail -2',
      'echo ===STAGE-GPUCOMPILER-DONE===',
    ].join('\n')
  : ':'
const frameworkStubStage = process.env.LIVE_FRAMEWORK_STUBS
  ? [
      'echo ===STAGE-FRAMEWORK-STUBS===',
      'MF=/runtime/System/Library/Frameworks/Metal.framework',
      'IF=/runtime/System/Library/Frameworks/IOKit.framework',
      'sudo -n mkdir -p /mnt/metalstub /mnt/iokitstub',
      'sudo -n mount -t tmpfs -o size=64m,mode=0755 tmpfs /mnt/metalstub || echo METAL-STUB-MOUNT-FAIL',
      'sudo -n cp -a "$MF"/. /mnt/metalstub/ && sudo -n cp /work/metal-framework-stub /mnt/metalstub/Metal && sudo -n chmod 755 /mnt/metalstub/Metal && sudo -n mount --bind /mnt/metalstub "$MF" && echo METAL-STUB-OK || echo METAL-STUB-FAIL',
      'sudo -n mount -t tmpfs -o size=8m,mode=0755 tmpfs /mnt/iokitstub || echo IOKIT-STUB-MOUNT-FAIL',
      'sudo -n cp -a "$IF"/. /mnt/iokitstub/ && sudo -n cp /work/iokit-framework-stub /mnt/iokitstub/Versions/A/IOKit && sudo -n chmod 755 /mnt/iokitstub/Versions/A/IOKit && sudo -n mount --bind /mnt/iokitstub "$IF" && echo IOKIT-STUB-OK || echo IOKIT-STUB-FAIL',
      'echo ===STAGE-FRAMEWORK-STUBS-DONE===',
    ].join('\n')
  : ':'
const nsProbe = process.env.LIVE_NS_PROBE
  ? [
      '(sleep 60;',
      'echo "===NSPROBE $(date)===";',
      'echo "self ns=$(readlink /proc/self/ns/mnt)";',
      'for p in 1; do echo "pid$p ns=$(readlink /proc/$p/ns/mnt)"; done;',
      'for p in $(pgrep -x launchd_sim); do echo "launchd pid=$p ns=$(readlink /proc/$p/ns/mnt) root=$(readlink /proc/$p/root)"; done;',
      'for p in $(pgrep -x metalhostd); do echo "metalhostd pid=$p ns=$(readlink /proc/$p/ns/mnt) root=$(readlink /proc/$p/root)"; sudo -n ls -ld /proc/$p/root/Volumes/SystemRoot/work/scratch 2>&1; sudo -n ls -l /proc/$p/root/Volumes/SystemRoot/work/scratch/ 2>&1; sudo -n ls -l /proc/$p/root/dev/shm/ 2>&1 | head -5; done;',
      'for p in $(pgrep -x mtlvk); do echo "mtlvk pid=$p ns=$(readlink /proc/$p/ns/mnt) root=$(readlink /proc/$p/root)"; done;',
      'echo "outer /work:"; ls -ld /work/scratch 2>&1; ls -l /dev/shm 2>&1 | head -5;',
      'echo "===NSPROBE-DONE===";',
      ') > /work/gpu/a64/nsprobe.log 2>&1 &'
    ].join('\n')
  : ':'
const watch = process.env.LIVE_WATCH
  ? `(for i in $(seq 1 1100); do sudo -n sh /work/sb-snap.sh >/dev/null 2>&1; if [ $((i % 6)) = 0 ]; then printf '%s size=%s pid=%s ring=%s\\n' "$i" "$(stat -c%s /work/sb-snap/sb-root.log 2>/dev/null || echo 0)" "$(cat /work/sb-snap/pid 2>/dev/null)" "$(stat -c%s /work/simfb.ring 2>/dev/null || echo 0)" >> /work/sb-snap/progress; fi; sleep ${process.env.LIVE_WATCH_SECS || 10}; done) &`
  : ':'
const holdLoop = hold > 0
  ? `for i in $(seq 1 ${Math.ceil(hold / 10)}); do printf 'HOLD t=%s size=%s ' "$i" "$(stat -c%s /work/simfb.ring 2>/dev/null || echo 0)"; if pgrep -f 'SpringBoard$' >/dev/null; then echo 'SpringBoard=1'; else echo 'SpringBoard=0'; fi; sleep 10;${liveDiag ? `${liveDiag};` : ''} done`
  : ''
const nsenterBind = [
  'for p in $(pgrep -x mldr); do',
  '  c=$(sudo -n cat /proc/$p/cmdline 2>/dev/null | tr "\\0" " ");',
  '  case "$c" in *launchd_sim*) ;; *) continue;; esac;',
  '  echo NSENTER-PID=$p CMD=$c;',
  '  sudo -n nsenter -t $p -m -- mkdir -p /mnt/simcache;',
  '  sudo -n nsenter -t $p -m -- mount -t ext4 -o ro /dev/wdb /mnt/simcache;',
  '  sudo -n nsenter -t $p -m -- ls -ld /Volumes/SystemRoot /Volumes/SystemRoot/runtime 2>&1;',
  '  sudo -n nsenter -t $p -m -- mkdir -p /Volumes/SystemRoot/runtime/System/Library/Caches/com.apple.dyld;',
  '  sudo -n nsenter -t $p -m -- mount --bind /mnt/simcache /Volumes/SystemRoot/runtime/System/Library/Caches/com.apple.dyld;',
  '  sudo -n nsenter -t $p -m -- findmnt -T /Volumes/SystemRoot/runtime/System/Library/Caches/com.apple.dyld;',
  '  sudo -n nsenter -t $p -m -- dd if=/Volumes/SystemRoot/runtime/System/Library/Caches/com.apple.dyld/dyld_sim_shared_cache_arm64 bs=1 skip=645263856 count=4 2>/dev/null | od -An -tx4;',

  'done',
].join(' ')
// containermanagerd writes container metadata (plist + POSIX owners) under
// $HOME/Containers and state under $HOME/Library/MobileContainerManager. The
// device data is a 9p export whose xattr/owner semantics make that write fail
// with WRITE_METADATA_DICTIONARY, so lsd (which asks for the system container
// URL) cannot start. launchd_sim builds its own mount namespace, so the mounts
// have to be made *inside* it, as soon as it exists and before containermanagerd
// does its first metadata write.
const mtlvkLogEnv = process.env.LIVE_MTLVK_LOG ? ` MTLVK_LOG=${process.env.LIVE_MTLVK_LOG}` : ''
const mtlvkStart = process.env.LIVE_MTLVK_SERVER
  ? [
      'exec >>/work/gpu/a64/mtlvk-start.log 2>&1',
      'echo "MTLVK-START $(date)"',
      'for i in $(seq 1 1200); do',
      '  p=""; for q in $(pgrep -x mldr); do c=$(sudo -n cat /proc/$q/cmdline 2>/dev/null | tr "\\0" " "); case "$c" in /Volumes/SystemRoot/runtime/sbin/launchd_sim*) p=$q;; esac; done;',
      '  [ -n "$p" ] && break;',
      '  sleep 0.05;',
      'done;',
      'echo "MTLVK-PID=$p";',
      '[ -n "$p" ] || exit 0;',
      // Darling translates guest paths by prefixing the Darling root, whose
      // /Volumes/SystemRoot exposes the Linux root. So a guest path
      // /Volumes/SystemRoot/work/scratch/mtlvk.sock reaches Linux /work/scratch,
      // not Linux /Volumes/SystemRoot/work/scratch. Bind the shared tmpfs at
      // both, and keep the socket itself in /dev/shm so both names show it.
      'sudo -n nsenter -t $p -m -- mkdir -p /work/scratch /Volumes/SystemRoot/work/scratch;',
      'sudo -n nsenter -t $p -m -- mount --bind /dev/shm /work/scratch; echo "BIND-WORK=$?";',
      'sudo -n nsenter -t $p -m -- mount --bind /dev/shm /Volumes/SystemRoot/work/scratch; echo "BIND-SR=$?";',
      'echo "PREFIX-SR $(sudo -n ls -ld /root/.darling/Volumes/SystemRoot 2>&1)";',
      'sudo -n nsenter -t $p -m -- env MTLVK_BASE=/work/gpu/a64 MTLVK_SOCKET=/dev/shm/mtlvk.sock MTLVK_IDLE_EXIT=' + (process.env.LIVE_MTLVK_IDLE_EXIT || '7200') + mtlvkLogEnv + ' nice -n -20 /work/gpu/a64/start-mtlvk; echo "MTLVK-RC=$?";',
      'for i in $(seq 1 900); do grep -q "listening" /work/gpu/a64/mtlvk.log 2>/dev/null && break; sleep 0.2; done;',
      'echo "MTLVK-LISTENING $(date)";',
      'sudo -n nsenter -t $p -m -- ls -l /dev/shm/mtlvk.sock /work/scratch/mtlvk.sock /Volumes/SystemRoot/work/scratch/mtlvk.sock 2>&1;',
      'mh=""; for i in $(seq 1 40); do mh=""; for q in $(pgrep -x mldr); do c=$(sudo -n cat /proc/$q/cmdline 2>/dev/null | tr "\\0" " "); case "$c" in */metalhostd*) mh=$q;; esac; done; [ -n "$mh" ] && break; sleep 1; done;',
      'echo "MH-PID=$mh";',
      'if [ -n "$mh" ]; then',
      // metalhostd may have started before mtlvk was listening and then refuses
      // clients for good. Kill it once; launchd's KeepAlive restarts it against
      // the now-live socket.
      '  sudo -n kill $mh; echo "MH-KILLED=$mh $(date)";',
      '  sleep 12;',
      '  echo "-- mtlvk conn after restart"; grep -a "conn" /work/gpu/a64/mtlvk.log | tail -3;',
      'fi;',
      'echo MTLVK-START-DONE',
      // The one-shot SpringBoard loader waits for this flag. Only create it
      // after backboardd has actually created the simfb display, so SpringBoard
      // starts with a populated FrontBoardServices display registry.
      'echo "DISPLAY-WAIT-START $(date)";',
      `for i in $(seq 1 ${Number(process.env.LIVE_DISPLAY_WAIT_SECS || 900)}); do`,
      '  if sudo -n nsenter -t $p -m -- grep -q "simfb: display" /dev/shm/com.apple.backboardd.log 2>/dev/null || grep -q "simfb: display" /work/device-a64/data/var/log/com.apple.backboardd.log 2>/dev/null; then',
      '    sleep 30;',
      '    sudo -n nsenter -t $p -m -- touch /dev/shm/display-ready;',
      '    sudo -n touch /work/display-ready; echo "DISPLAY-READY $(date)"; break;',
      '  fi;',
      '  sleep 1;',
      'done;',
    ].join('\n')
  : ':'
const cmMount = [
  'for i in $(seq 1 400); do',
  '  p=$(pgrep -f launchd_sim | head -1);',
  '  [ -n "$p" ] && break;',
  '  sleep 0.05;',
  'done;',
  'echo TMP-NS-PID=$p;',
  '[ -n "$p" ] || exit 0;',
  'D=/work/device-a64/data;',
  'D2=/Volumes/SystemRoot/work/device-a64/data;',
  'for x in $D $D2; do',
  '  sudo -n nsenter -t $p -m -- mkdir -p $x/tmp $x/Library/FrontBoard $x/hid;',
  'done;',
  'sudo -n nsenter -t $p -m -- mount -t tmpfs -o size=128m,mode=0777 tmpfs $D/tmp; echo TMP-MOUNT=$?;',
  'sudo -n nsenter -t $p -m -- mount -t tmpfs -o size=64m,mode=0700 tmpfs $D/Library/FrontBoard; echo TMP-MOUNT-FRONTBOARD=$?;',
  'sudo -n nsenter -t $p -m -- mount -t tmpfs -o size=1m,mode=0777 tmpfs $D/hid; echo TMP-MOUNT-HID=$?;',
  'sudo -n nsenter -t $p -m -- rm -f $D/hid/simhid.sock;',
  'sudo -n nsenter -t $p -m -- findmnt -T $D/tmp;',
  // The one-shot loader must run from the runtime root's /bin because launchd
  // prefixes ProgramArguments[0] with it. Stage a tiny /bin containing the
  // real launchctl and the loadspringboard helper, then bind it over /bin.
  'sudo -n nsenter -t $p -m -- mkdir -p /mnt/loaderbin;',
  'sudo -n nsenter -t $p -m -- mount -t tmpfs -o size=4m,mode=0755 tmpfs /mnt/loaderbin; echo LOADER-BIN-TMPFS=$?;',
  'sudo -n nsenter -t $p -m -- cp /runtime/bin/launchctl /mnt/loaderbin/launchctl; echo LOADER-LC=$?;',
  'sudo -n nsenter -t $p -m -- cp /work/loadspringboard /mnt/loaderbin/loadspringboard; echo LOADER-H=$?;',
  'sudo -n nsenter -t $p -m -- chmod 755 /mnt/loaderbin/launchctl /mnt/loaderbin/loadspringboard;',
  'sudo -n nsenter -t $p -m -- mount --bind /mnt/loaderbin /runtime/bin; echo LOADER-BIN-BIND=$?;',
].join(' ')
// containermanagerd opens its REFERENCES SQLite database
// (data/Library/MobileContainerManager/references.sqlite3) at startup. SQLite
// uses MAP_SHARED mmap for the DB and its WAL -shm, which the 9p work export
// does not support: sqlite3_open_v2 returns SQLITE_IOERR_MMAP (0x150a), MCM's
// error path corrupts the captured URL and the daemon SIGSEGVs in
// -[NSURL path] (see experiments/2026-12-07-cm-crash). Keep that directory on
// tmpfs, seeded from the on-disk copy so container state survives reboots.
//   LIVE_CM_TMPFS=all  -> also move the Containers tree
//   LIVE_CM_TMPFS=none -> leave the DB on 9p (control experiment)
const cmMountDB = process.env.LIVE_CM_TMPFS === 'none'
  ? ':'
  : [
      'for i in $(seq 1 400); do',
      '  p=$(pgrep -f launchd_sim | head -1);',
      '  [ -n "$p" ] && break;',
      '  sleep 0.05;',
      'done;',
      '[ -n "$p" ] || exit 0;',
      'D=/work/device-a64/data;',
      'sudo -n nsenter -t $p -m -- mkdir -p $D/Library/MobileContainerManager /work/cm-db-seed;',
      'sudo -n nsenter -t $p -m -- cp -a $D/Library/MobileContainerManager/. /work/cm-db-seed/; echo CM-SEED=$?;',
      'sudo -n nsenter -t $p -m -- mount -t tmpfs -o size=64m,mode=0700 tmpfs $D/Library/MobileContainerManager; echo CM-MOUNT-DB=$?;',
      'sudo -n nsenter -t $p -m -- cp -a /work/cm-db-seed/. $D/Library/MobileContainerManager/; echo CM-RESTORE=$?;',
      // The -shm is a live shared-memory file; never carry it across boots.
      'sudo -n nsenter -t $p -m -- rm -f $D/Library/MobileContainerManager/*-shm;',
      process.env.LIVE_CM_TMPFS === 'all'
        ? 'sudo -n nsenter -t $p -m -- mkdir -p $D/Containers; sudo -n nsenter -t $p -m -- mount -t tmpfs -o size=512m,mode=0700 tmpfs $D/Containers; echo CM-MOUNT-CONTAINERS=$?;'
        : 'echo CM-MOUNT-CONTAINERS=skipped;',
    ].join(' ')
// LaunchServices keeps its CSStore database (System-com.apple.LaunchServices-
// *-v2.csstore) in data/var/db/lsd. CSStore is a memory-mapped B-tree that
// mutates pages during the rebuild, i.e. the same 9p mmap/small-write problem
// that broke containermanagerd's SQLite DB. With LIVE_LS_TMPFS=1, seed a tmpfs
// from the on-disk database and let lsd use it. lsd waits for the marker file
// (loader: SIMUWEB_LS_TMPFS=1) so the mount is in place before it opens the DB.
const lsMountDB = process.env.LIVE_LS_TMPFS
  ? [
      'for i in $(seq 1 400); do',
      '  p=$(pgrep -f launchd_sim | head -1);',
      '  [ -n "$p" ] && break;',
      '  sleep 0.05;',
      'done;',
      '[ -n "$p" ] || exit 0;',
      'D=/work/device-a64/data;',
      'sudo -n rm -f /work/ls-tmpfs-ready;',
      'sudo -n nsenter -t $p -m -- mkdir -p $D/var/db/lsd /work/lsd-db-seed;',
      'sudo -n nsenter -t $p -m -- cp -a $D/var/db/lsd/. /work/lsd-db-seed/; echo LS-SEED=$?;',
      'sudo -n nsenter -t $p -m -- mount -t tmpfs -o size=256m,mode=0755 tmpfs $D/var/db/lsd; echo LS-MOUNT=$?;',
      'sudo -n nsenter -t $p -m -- cp -a /work/lsd-db-seed/. $D/var/db/lsd/; echo LS-RESTORE=$?;',
      'sudo -n nsenter -t $p -m -- touch /work/ls-tmpfs-ready; echo LS-READY=$?;',
    ].join(' ')
  : ':'
const hidTap = process.env.LIVE_HID_TAP
  ? [
      'echo ===HID-TAP===',
      'for i in $(seq 1 900); do',
      '  p=""; for q in $(pgrep -x mldr); do c=$(sudo -n cat /proc/$q/cmdline 2>/dev/null | tr "\\0" " "); case "$c" in /Volumes/SystemRoot/runtime/sbin/launchd_sim*) p=$q;; esac; done;',
      '  [ -n "$p" ] || { sleep 1; continue; };',
      '  if sudo -n nsenter -t $p -m -- test -S /work/device-a64/data/hid/simhid.sock; then break; fi;',
      '  sleep 1;',
      'done;',
      'echo "HID-SOCK-PID=$p";',
      'sleep 60;',
      'for i in $(seq 1 12); do',
      '  sudo -n nsenter -t $p -m -- /work/gpu/a64/simtouch-client /work/device-a64/data/hid/simhid.sock 0.5 0.5; echo "HID-TAP-$i=$?";',
      '  sleep 30;',
      'done;',
    ].join('\n')
  : ':'
const mtlvkTest = process.env.LIVE_MTLVK_TEST
  ? [
      'echo ===MTLVK-TEST===',
      'sudo -n nsenter -t 1 -m -- env LD_LIBRARY_PATH=/work/gpu/a64/lavapipe VK_ICD_FILENAMES=/work/gpu/a64/lavapipe/lvp_icd.work.json VK_LOADER_DEBUG=error,warn /work/gpu/a64/mtlvk --list-gpus > /work/gpu/a64/list_ns.out 2>&1; echo MTLVK-LIST-RC=$?',
      'sudo -n cat /work/gpu/a64/list_ns.out 2>&1 | head -50',
      'echo ===MTLVK-TEST-DONE===',
    ].join('\n')
  : ':'
const mtlvkSrvTest = process.env.LIVE_MTLVK_SRV_TEST
  ? [
      'echo ===MTLVK-SRV-TEST===',
      'sudo -n nsenter -t 1 -m -- env MTLVK_BASE=/work/gpu/a64 MTLVK_SOCKET=/dev/shm/mtlvk.sock /work/gpu/a64/start-mtlvk; echo SRV-RC=$?',
      'sleep 3;',
      'sudo -n nsenter -t 1 -m -- ls -l /dev/shm/mtlvk.sock; echo SOCK-RC=$?;',
      'sudo -n nsenter -t 1 -m -- ps -eo pid,comm,args | grep mtlvk | grep -v grep;',
      'sudo -n cat /work/gpu/a64/mtlvk.log 2>&1 | head -30;',
      'echo ===MTLVK-SRV-TEST-DONE===',
    ].join('\n')
  : ':'
// LIVE_CACHE_PATCH: replace the ARMv8.3 LDAPR at libc++ offset 0x1532c in the
// dyld cache with the ARMv8.0 LDAR encoding (kwemu supports LDAR; the LDAPR
// SIGILL emulation is not reached in the child mldr). LIVE_CACHE_RW=1 is
// required so /dev/wdb can be mounted read-write for the edit.
const cachePatch = process.env.LIVE_CACHE_PATCH
  ? [
      'echo ===CACHE-PATCH===',
      'sudo -n mkdir -p /mnt/cachepatch',
      'sudo -n mount -t ext4 /dev/wdb /mnt/cachepatch || sudo -n mount -t ext4 /dev/vdb /mnt/cachepatch',
      'printf "\\011\\375\\337\\310" | sudo -n dd of=/mnt/cachepatch/dyld_sim_shared_cache_arm64 bs=1 seek=$((0x1421732c)) conv=notrunc',
      'sudo -n sync',
      'sudo -n dd if=/mnt/cachepatch/dyld_sim_shared_cache_arm64 bs=1 skip=$((0x1421732c)) count=4 2>/dev/null | /usr/bin/od -An -tx1',
      'sudo -n umount /mnt/cachepatch',
      'echo ===CACHE-PATCH-DONE===',
    ].join('\n')
  : ':'
const script = [
  'set -x',
  // mldr reserves high descriptors for RPC sockets and defaults to 1023 when the soft limit is unlimited.
  ...(launchdBoot ? [
    'limit=$(ulimit -Sn); if [ "$limit" = unlimited ] || [ "$limit" -lt 4096 ]; then ulimit -Sn 4096; fi',
    'printf "LIVE_LAUNCHD_NOFILE=%s\\n" "$(ulimit -Sn)"',
  ] : []),
  'sudo -n rm -rf /root/.darling',
  'sudo -n rm -f /work/display-ready /work/.springboard-loaded',
  'sudo -n mkdir -p /opt',
  'sudo -n ln -sfn /work/darling-x86sim /opt/darling-x86sim',
  'sleep 1',
  'ls -l /dev/wd* /dev/vd* 2>&1',
  cachePatch,
  'sudo -n mkdir -p /mnt/simcache',
  'sudo -n mount -t ext4 -o ro /dev/wdb /mnt/simcache || sudo -n mount -t ext4 -o ro /dev/vdb /mnt/simcache',
  'sudo -n mount --bind /mnt/simcache /runtime/System/Library/Caches/com.apple.dyld',
  'sudo -n ls -l /runtime/System/Library/Caches/com.apple.dyld | head',
  'echo ===CACHEMOUNT===',
  'sudo -n findmnt -T /runtime/System/Library/Caches/com.apple.dyld 2>&1',
  'sudo -n stat -c "%d %i %s %n" /runtime/System/Library/Caches/com.apple.dyld/dyld_sim_shared_cache_arm64 /mnt/simcache/dyld_sim_shared_cache_arm64 2>&1',
  ...(process.env.LIVE_RT_HIDE ? [
    'echo ===RT-HIDE===',
    'sudo -n sh -c \'while read d; do [ -d "$d" ] && mount -t tmpfs -o size=1m tmpfs "$d" 2>/dev/null; done < /work/rt-hide-dirs.txt\' 2>&1 || true',
    'echo RT-HIDE-DONE',
  ] : []),
  // Job stderr must be local (9p writes can stall) but launchd_sim crashes on
  // /dev/shm path actions. A tmpfs on the work mount is local and uses the
  // /Volumes/SystemRoot/work path style launchd already handles.
  'sudo -n mkdir -p /Volumes/SystemRoot/work/logs',
  'sudo -n mount -t tmpfs -o size=32m tmpfs /Volumes/SystemRoot/work/logs || true',
  mtlvkTest,
  mtlvkSrvTest,
  gpuStage,
  frameworkStubStage,
  watch,
  hold > 0
    ? `(${mtlvkStart}) & (${hidTap}) & (${nsProbe}) & (${stage}) & ${boot} & LP=$!; (${cmMount}) & (${cmMountDB}) & (${lsMountDB}) & sleep 8; ${launchdBoot ? nsenterBind : ':'}; wait $LP; echo LAUNCHD_RC=$?; ${holdLoop}`
    : `(${mtlvkStart}) & (${hidTap}) & (${nsProbe}) & ${boot} & LP=$!; (${cmMount}) & (${cmMountDB}) & (${lsMountDB}) & sleep 8; ${launchdBoot ? nsenterBind : ':'}; wait $LP; echo LAUNCHD_RC=$?`,
  'echo ===CONSOLE===',
  `sudo -n cat ${consolePath} 2>&1; echo "-- console snapshot"; sudo -n tail -400 /work/sb-snap/console.log 2>&1`,
  'echo ===CORES===',
  'sudo -n ls -l /work/core.* /work/core 2>&1',
  'echo ===PROCS===',
  'sudo -n ps -eo pid,stat,pcpu,comm,args | grep -E "launchd_sim|SpringBoard|backboardd|iconservices|darlingserver|launchctl|runningboardd|configd|lsd|metalhostd|cfprefsd|notifyd|logd|mtlvk" | grep -v grep | cut -c1-200',
  'echo ===RING===',
  'sudo -n ls -l /work/simfb.ring /dev/shm/ 2>&1',
  'echo ===DEVLOG===',
  'for f in /work/device-a64/data/var/log/*.log /Volumes/SystemRoot/work/logs/*.log /dev/shm/com.apple.*.log /dev/shm/com.simuweb.*.log; do [ -f "$f" ] || continue; echo "-- $f"; sudo -n tail -30 "$f"; done',
  'echo ===SPRINGBOARDTAIL===',
  'sudo -n tail -500 /Volumes/SystemRoot/work/logs/com.apple.SpringBoard.log 2>&1; sudo -n tail -500 /dev/shm/com.apple.SpringBoard.log 2>&1',
  'echo ===SBWATCH===',
  'sudo -n cat /work/sb-snap/pid 2>&1; sudo -n cat /work/sb-snap/progress 2>&1 | tail -30; sudo -n ls -l /work/sb-snap 2>&1; sudo -n cat /work/sb-snap/syscall /work/sb-snap/stack 2>&1; echo "-- sb-root.log"; sudo -n tail -200 /work/sb-snap/sb-root.log 2>&1; echo "-- sb-fd1.log"; sudo -n tail -200 /work/sb-snap/sb-fd1.log 2>&1; echo "-- backboardd"; sudo -n tail -100 /work/sb-snap/backboardd.log 2>&1; echo "-- startspringboard"; sudo -n tail -50 /work/sb-snap/startspringboard.log 2>&1; echo "-- last-stat"; sudo -n cat /work/sb-snap/last-stat 2>&1; echo "-- last-status"; sudo -n cat /work/sb-snap/last-status 2>&1',
  'echo ===LAUNCHDLOG===',
  'for f in $(sudo -n find /root/.darling -name launchd.log 2>/dev/null); do echo "-- $f"; sudo -n tail -2000 "$f"; sudo -n cp "$f" /work/launchd-full.log; done',
  'echo ===DSERVER===',
  'for f in $(sudo -n find /root/.darling /private/var -name dserver.log 2>/dev/null); do echo "-- $f"; sudo -n tail -200 "$f"; done',
  'echo ===DSERVEREXE===',
  'for p in $(sudo -n pgrep darlingserver); do echo "pid=$p exe=$(sudo -n readlink /proc/$p/exe)"; done',
  'sudo -n md5sum /work/darling-x86sim/bin/darlingserver',
  'echo ===STACKS===',
  'sudo -n sh /work/dump-live-tasks.sh 2>&1',
  'echo ===FDS===',
  'for p in $(sudo -n pgrep -f "SpringBoard$|backboardd$"); do echo "-- fds pid=$p"; sudo -n ls -l /proc/$p/fd 2>&1 | tail -25; done',
  'echo ===DMESG===',
  'sudo -n dmesg | tail -40',
  'echo LIVE_NODE_DONE',
].join('\n')

try {
  const out = await vm.exec('/bin/sh', ['-c', script])
  text += `\n[exec exit=${out.exitCode} signal=${out.signal} elapsed=${((Date.now() - started) / 1000).toFixed(1)}s]\n${out.stdout}\n${out.stderr}\n`
  console.log(`\n[exec exit=${out.exitCode} signal=${out.signal} elapsed=${((Date.now() - started) / 1000).toFixed(1)}s]\n${out.stdout}\n${out.stderr}`)
  fs.writeFileSync(logPath, text)
  const ringPath = path.join(work, 'simfb.ring')
  const ring = fs.existsSync(ringPath) ? fs.statSync(ringPath).size : 0
  console.log(`LIVE_NODE ring=${ring} bytes log=${logPath}`)
  const frames = text.match(/^simfb: frame [1-9]\d* \d+x\d+ \(display \d+\)\r?$/gm)
  const display = text.match(/simfb: display 1/g)
  console.log(`LIVE_NODE frames=${frames ? frames.length : 0} display=${display ? display.length : 0}`)
  // A directly-run UIKit fixture writes its own SFBR ring instead of going
  // through simfb, so accept its SIMUWEB_FPS line and ring sequence.
  const fps = text.match(/SIMUWEB_FPS frames=(\d+) distinct=(\d+) sec=([0-9.]+) fps=([0-9.]+) tap_ms=([0-9.]+)/)
  let ringSeq = 0
  if (fs.existsSync(ringPath)) {
    const head = Buffer.alloc(40)
    const fd = fs.openSync(ringPath, 'r')
    try { fs.readSync(fd, head, 0, 40, 0) } finally { fs.closeSync(fd) }
    if (head.subarray(0, 4).toString() === 'SFBR') ringSeq = Number(head.readBigUInt64LE(32))
  }
  if (fps)
    console.log(`LIVE_NODE fixture_frames=${fps[1]} distinct=${fps[2]} sec=${fps[3]} fps=${fps[4]} tap_ms=${fps[5]} ring_seq=${ringSeq}`)
  if ((frames?.length && ringSeq > 0) || (fps && Number(fps[1]) >= 300 && Number(fps[2]) >= 300 && ringSeq >= 300))
    console.log('LIVE_NODE_PASS')
  else process.exitCode = 1
} finally {
  logFile.end()
  // vm.close() can wait on a killed-but-unreaped simulator process; the
  // measurements are already written, so cap the teardown.
  await Promise.race([
    Promise.resolve(vm.close?.()).catch(() => {}),
    new Promise((r) => setTimeout(r, 3000)),
  ])
  process.exit(process.exitCode ?? 0)
}
