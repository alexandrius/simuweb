// Boot the simulator userspace (launchd_sim, SpringBoard, backboardd) in the
// unkernel Node runtime, without the browser's HTTP 9p hop. This isolates the
// darlingserver/live-display work from browser I/O speed.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createKernelOn, encodeSnapshot, decodeSnapshot } from '../public/unkernel/_chunks/core.mjs'
import { encodeGpuStateFile, parseGpuStateFile } from '../public/m2w/statefile.mjs'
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
// Multi-vCPU (SMP) works on this runner too: public/unkernel/_chunks/node.mjs
// spawns CPU workers as module workers on Deno (spawnNodeWorker's embedded
// spawnCpu uses a base64 data: module URL). Snapshots must match LIVE_CPUS: the
// warm 4-vCPU snapshot restores only with LIVE_CPUS=4.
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
  // Guest-side patch helpers (fixldapr2 + sites, quiesce, patch*.pl, ...) and
  // the current mallocshim live in tracked sources outside the gitignored
  // work tree; seed missing copies so a fresh checkout can boot the same way.
  const guestSrc = path.resolve('scripts/live-guest')
  for (const name of fs.readdirSync(guestSrc)) {
    const dst = path.join(work, name)
    if (!fs.existsSync(dst)) {
      fs.copyFileSync(path.join(guestSrc, name), dst)
      try { fs.chmodSync(dst, name === 'fixldapr2' || name === 'fixudot_once' ? 0o755 : 0o644) } catch {}
      console.error(`LIVE_NODE healed ${dst}`)
    }
  }
  const mallocDst = path.join(work, 'mallocshim.dylib')
  const mallocSrc = path.resolve('port/mallocshim/mallocshim.dylib')
  if (!fs.existsSync(mallocDst) && fs.existsSync(mallocSrc)) {
    fs.copyFileSync(mallocSrc, mallocDst)
    try { fs.chmodSync(mallocDst, 0o755) } catch {}
    console.error(`LIVE_NODE healed ${mallocDst}`)
  }
}

// Warm-VM checkpoint support (env-gated):
//   LIVE_SNAPSHOT_SAVE=<path> + LIVE_SNAPSHOT_TRIGGER=<file>: boot normally; when
//     the host creates the trigger file, park the kernel and write an encoded
//     unkernel machine snapshot (RAM + vCPU/device state + disk seals).
//   LIVE_RESTORE=<path>: resume that snapshot instead of booting; guest tasks
//     (launchd_sim/SpringBoard/backboardd/metalhostd) continue from RAM.
//     Restore mode also starts the localhost touch bridge (LIVE_TOUCH_PORT,
//     default 5191; LIVE_TOUCH_BRIDGE=0 disables it) and defaults to
//     LIVE_KERNEL_WORKER=1 so HTTP stays responsive (0 forces inline).
//     LIVE_TOUCH_DEBUG=1 adds stderr/command logging and POST /debug/exec.
let restoreSnap
let restoreLoadT0 = 0
if (process.env.LIVE_RESTORE) {
  const rp = process.env.LIVE_RESTORE
  restoreLoadT0 = Date.now()
  const raw = fs.readFileSync(rp)
  restoreSnap = decodeSnapshot(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
  console.error(`SNAPSHOT_LOADED path=${rp} bytes=${raw.length} mem=${restoreSnap.memory.byteLength} cpus=${restoreSnap.cpus ?? 1} monotonicMs=${restoreSnap.monotonicMs} load_ms=${Date.now() - restoreLoadT0}`)
}
// Network device (unkernel kwnet). Cold boots opt in with LIVE_NET=1;
// restoring a snapshot that was built with kwnet re-attaches a direct backend
// with the saved MAC so the snapshot device check matches. LIVE_NET=0
// disables it for old snapshots.
const savedNetMac = restoreSnap?.devices?.network?.mac
const netEnv = process.env.LIVE_NET
const useNet = netEnv === '1' || (netEnv !== '0' && Array.isArray(savedNetMac) && savedNetMac.length === 6)
const netSpec = useNet ? {
  kind: 'net',
  backend: { kind: 'direct' },
  mac: Array.isArray(savedNetMac) && savedNetMac.length === 6
    ? savedNetMac.map((b) => b.toString(16).padStart(2, '0')).join(':')
    : (process.env.LIVE_NET_MAC || '52:54:00:12:34:56'),
} : undefined
if (netSpec) console.error(`LIVE_NET direct mac=${netSpec.mac}`)

const vm = await createKernelOn(platform, {
  distro: path.resolve('public/unkernel/debian.erofs'),
  memoryMiB: mem,
  cpus,
  ...(netSpec ? { net: netSpec } : {}),
  // Run the kernel host + vCPU in a worker thread so the Deno main thread
  // stays free for the HTTP touch bridge: inline mode runs CPU 0 on the main
  // thread and starves HTTP for ~0.7-1.6 s per request under GPU load.
  // Restored VMs default to worker mode (LIVE_KERNEL_WORKER=0 forces inline);
  // boot/save runs stay inline unless LIVE_KERNEL_WORKER=1.
  worker: process.env.LIVE_KERNEL_WORKER === '1' || (!!restoreSnap && process.env.LIVE_KERNEL_WORKER !== '0'),
  disks,
  mounts: {
    '/work': traceFs(nodeFs(work)),
    '/runtime': { fs: (() => {
      const base = nodeFs(runtime)
      const metalOverride = '/System/Library/Frameworks/Metal.framework/Metal'
      const metalFs = nodeFs(process.env.LIVE_METAL_HOST_DIR || '/tmp/opencode/metal-host')
      return {
        ...base,
        async getattr(p) {
          if (p === metalOverride) {
            try { return await metalFs.getattr('/Metal') } catch {}
          }
          return base.getattr(p)
        },
        async readdir(p) {
          const out = await base.readdir(p)
          if (p === '/System/Library/Frameworks/Metal.framework') {
            try {
              const a = await metalFs.getattr('/Metal')
              if (!out.some((e) => e.name === 'Metal'))
                out.push({ name: 'Metal', type: a.type, ino: a.ino, dev: a.dev })
            } catch {}
          }
          return out
        },
        open(p, flags) {
          if (p === metalOverride)
            return metalFs.open('/Metal', flags)
          return base.open(p, flags)
        },
        async readlink(p) {
          if (p === metalOverride) return metalFs.readlink('/Metal')
          return base.readlink(p)
        },
      }
    })(), readOnly: true },
  },
  ...(restoreSnap ? { restore: restoreSnap } : {}),
})

// Host GPU for the guest's metal2webgpu (m2w) path: the guest's metalhostd talks
// to /work/m2w/m2w_server, which exports its arena PFNs over AF_VSOCK port 1019
// and rings doorbells; this Deno process replays the batches on WebGPU.
const m2wHost = { g: null, ready: false, error: null, batches: 0, logs: [], conns: 0, map: null, savedState: null };
const m2wStatusPath = () => path.join(work, 'm2w-host.status');
let m2wStatusTimer = null;
function startM2wStatus() {
  if (m2wStatusTimer) return;
  let last = '';
  m2wStatusTimer = setInterval(() => {
    let busy = false;
    try { busy = !!m2wHost.g?.busy?.(); } catch {}
    const j = JSON.stringify({ ready: m2wHost.ready, busy, batches: m2wHost.batches, conns: m2wHost.conns, error: m2wHost.error, ts: Date.now() });
    if (j === last) return;
    last = j;
    try { fs.writeFileSync(m2wStatusPath(), j); } catch {}
  }, 100);
  m2wStatusTimer.unref?.();
}
async function saveM2wState(sidecarPath) {
  const g = m2wHost.g;
  if (!g) throw new Error('m2w: no host GPU state to save');
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await g.idle?.(); } catch {}
    const saved = await g.save();
    if (!saved?.refused) {
      const blobs = [...saved.blobs];
      for await (const b of saved.textures()) blobs.push(b);
      const bytes = encodeGpuStateFile({ json: saved.json, blobs });
      const tmp = sidecarPath + '.tmp';
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, sidecarPath);
      console.log(`M2W_STATE_SAVED path=${sidecarPath} bytes=${bytes.length} blobs=${blobs.length} textures=${saved.textureCount} ms=${Math.round(saved.ms ?? 0)}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('m2w: host GPU state save refused (work under way)');
}
async function startM2wHost(vm, savedState = null) {
  const guestMem = vm?.memory ?? vm?.kernel?.memory?.buffer;
  if (!guestMem) throw new Error('LIVE_M2W: guest RAM is not accessible (worker mode needs the memory buffer)');
  const { createGpu } = await import('../public/m2w/gpu.mjs');
  const wasm = fs.readFileSync(new URL('../public/m2w/airwgsl_js.wasm', import.meta.url));
  const ram = new Uint8Array(guestMem);
  const map = m2wHost.map = { base: 0, size: 0, pfns: null, ram };
  const readExact = async (reader, n) => {
    const out = new Uint8Array(n); let at = 0;
    while (at < n) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`m2w: eof at ${at}/${n}`);
      const take = Math.min(n - at, value.length);
      out.set(value.subarray(0, take), at); at += take;
      if (take < value.length) throw new Error('m2w: unexpected extra bytes');
    }
    return out;
  };
  const mem = {
    read: (h, n) => {
      let off = h - map.base; if (off < 0 || off + n > map.size) throw new Error(`m2w: read out of arena ${h.toString(16)}+${n}`);
      const out = new Uint8Array(n); let pos = 0;
      while (pos < n) {
        const page = Math.floor(off / 4096), inPage = off % 4096, chunk = Math.min(n - pos, 4096 - inPage);
        const pfn = map.pfns?.[page]; if (pfn === undefined) throw new Error('m2w: missing pfn ' + page);
        out.set(ram.subarray(pfn * 4096 + inPage, pfn * 4096 + inPage + chunk), pos);
        off += chunk; pos += chunk;
      }
      return out;
    },
    write: (h, bytes) => {
      let off = h - map.base; if (off < 0 || off + bytes.length > map.size) throw new Error(`m2w: write out of arena ${h.toString(16)}+${bytes.length}`);
      let pos = 0;
      while (pos < bytes.length) {
        const page = Math.floor(off / 4096), inPage = off % 4096, chunk = Math.min(bytes.length - pos, 4096 - inPage);
        const pfn = map.pfns?.[page]; if (pfn === undefined) throw new Error('m2w: missing pfn ' + page);
        ram.set(bytes.subarray(pos, pos + chunk), pfn * 4096 + inPage);
        off += chunk; pos += chunk;
      }
    },
    readU32: (h) => new DataView(mem.read(h, 4).buffer).getUint32(0, true),
    readU64: (h) => new DataView(mem.read(h, 8).buffer).getBigUint64(0, true),
    writeU64: (h, v) => { const b = new ArrayBuffer(8); new DataView(b).setBigUint64(0, BigInt(v), true); mem.write(h, new Uint8Array(b)); },
  };
  vm.vsock.listen(1019, async (conn) => {
    m2wHost.conns++;
    let doorbells = 0
    try {
      const reader = conn.readable.getReader();
      const hdr = await readExact(reader, 32);
      const dv = new DataView(hdr.buffer);
      const magic = dv.getUint32(0, true), version = dv.getUint32(4, true);
      const arenaBase = dv.getBigUint64(8, true), arenaSize = dv.getBigUint64(16, true), npages = dv.getUint32(24, true);
      if (magic !== 0x4d325247 || version !== 1) throw new Error('m2w: bad registration header');
      const pfnBytes = await readExact(reader, npages * 4);
      map.base = Number(arenaBase); map.size = Number(arenaSize);
      map.pfns = new Uint32Array(pfnBytes.buffer, pfnBytes.byteOffset, npages);
      let g = m2wHost.g;
      if (!g) {
        g = await createGpu({ gpu: navigator.gpu, mem, airwgsl: wasm, log: (s) => { m2wHost.logs.push(s); console.log('[m2w-gpu] ' + s); }, env: { XNU_GPU_TRACE: process.env.LIVE_M2W_TRACE === '1' ? '1' : '' } });
        m2wHost.g = g;
        if (savedState) {
          const saved = parseGpuStateFile(savedState);
          const r = await g.load({ json: saved.json, blob: saved.blob });
          console.log(`[m2w-host] loaded GPU state bytes=${saved.bytes} ms=${Math.round(r?.ms ?? 0)}`);
        } else {
          g.submit(BigInt(map.base), BigInt(map.size), 0n, 2n);
        }
      }
      m2wHost.ready = true;
      startM2wStatus();
      console.log(`[m2w-host] ready arena=${(map.size / 1048576).toFixed(0)} MiB pages=${npages} conns=${m2wHost.conns}`);
      for (;;) {
        const db = await readExact(reader, 40);
        const d = new DataView(db.buffer);
        if (d.getUint32(0, true) !== 1) throw new Error('m2w: bad doorbell');
        const arena = d.getBigUint64(8, true), h = d.getBigUint64(16, true), len = d.getBigUint64(24, true), seq = d.getBigUint64(32, true);
        doorbells++;
        m2wHost.batches++;
        g.submit(h, len, arena, seq);
      }
    } catch (e) {
      const eq = String(e?.message || e);
      // A restored snapshot's m2w_server may still hold its old dead vsock
      // connection; that stale link closes with no doorbells before the live
      // process reconnects. Do not count it as a host GPU failure.
      const stale = doorbells === 0 && /^m2w: eof at 0\/40$/.test(eq);
      if (stale) console.log('[m2w-host] stale connection closed');
      else {
        if (!m2wHost.error) m2wHost.error = String(e?.stack || e);
        console.log('[m2w-host] connection error: ' + eq);
      }
    }
  });
  console.log('[m2w-host] listening on vsock port 1019');
}

if (process.env.LIVE_M2W === '1' && !restoreSnap) await startM2wHost(vm);
if (process.env.LIVE_M2W === '1' && restoreSnap) {
  const statePath = process.env.LIVE_M2W_LOAD_STATE || (process.env.LIVE_RESTORE + '.m2wgpu');
  const stateBytes = fs.existsSync(statePath) ? fs.readFileSync(statePath) : null;
  if (!stateBytes) throw new Error(`LIVE_M2W: no GPU state sidecar at ${statePath}`);
  console.log(`M2W_STATE_LOAD path=${statePath} bytes=${stateBytes.length}`);
  await startM2wHost(vm, stateBytes);
  const rr = await vm.exec('/bin/sh', ['-c', 'sudo -n pkill -USR1 -x m2w_server 2>/dev/null || pkill -USR1 -x m2w_server 2>/dev/null || true'], { timeout: 8000 }).catch((e) => ({ stdout: '', stderr: String(e?.message || e) }));
  console.log('M2W_RECONNECT_SIGNAL', (rr.stdout || '').trim(), (rr.stderr || '').trim());
}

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

// Host-side control bridge for restored VMs. The browser viewer cannot reach
// the outer Linux guest directly; this localhost HTTP server turns validated
// touch/button requests into real simhid protocol lines. A persistent root
// Perl helper is spawned once on pipes (vm.spawn, pty:false, user:root) inside
// launchd_sim's mount namespace, so each event is just a pipe round trip (no
// per-event sudo/nsenter/perl startup). The one-shot /debug/exec endpoint
// (LIVE_TOUCH_DEBUG=1) remains for diagnosing the restored guest.
const TOUCH_SOCKET = '/work/device-a64/data/hid/simhid.sock'
const PERL_DAEMON = [
  'use strict; use warnings; use Socket qw(SOCK_STREAM); use IO::Socket::UNIX;',
  '$| = 1;',
  'my $sock = shift @ARGV;',
  'print STDERR "[hid-daemon] ready pid=$$ sock=$sock\\n";',
  'while (defined(my $line = <STDIN>)) {',
  '  $line =~ s/\\r?\\n$//;',
  '  my @f = split / /, $line;',
  '  my $id = shift @f;',
  '  my $kind = shift @f;',
  '  next unless defined $id && $id =~ /^\\d+$/;',
  '  my $err = "";',
  '  eval {',
  '    die "missing kind\\n" unless defined $kind;',
  '    if ($kind eq "touch") {',
  '      my ($phase, $x, $y, $edge) = @f;',
  '      die "bad touch args\\n" unless defined $phase && defined $x && defined $y;',
  '      my $s = IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $sock) or die "connect $sock: $!\\n";',
  '      my $l = "touch $phase $x $y" . (defined $edge && length $edge ? " $edge" : "");',
  '      print $s "$l\\n" or die "write: $!\\n";',
  '      close $s or die "close: $!\\n";',
  '    } elsif ($kind eq "press") {',
  '      my ($name, $hold_ms) = @f;',
  '      die "bad press args\\n" unless defined $name;',
  '      $hold_ms = 100 unless defined $hold_ms && $hold_ms =~ /^\\d+$/;',
  '      my $s = IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $sock) or die "connect $sock: $!\\n";',
  '      print $s "button $name down\\n" or die "write: $!\\n";',
  '      select undef, undef, undef, $hold_ms / 1000.0;',
  '      print $s "button $name up\\n" or die "write: $!\\n";',
  '      close $s or die "close: $!\\n";',
  '    } elsif ($kind eq "applog") {',
  '      my $rest = join(" ", @f);',
  '      die "bad applog\\n" unless length $rest;',
  '      open(my $af, ">>", "/work/device-a64/data/tmp/simuweb-app-touch.log") or die "applog open: $!\\n";',
  '      print $af "$rest\\n" or die "applog write: $!\\n";',
  '      close $af or die "applog close: $!\\n";',
  '    } else {',
  '      die "unknown kind $kind\\n";',
  '    }',
  '  };',
  '  if ($@) { $err = $@; $err =~ s/\\s+/ /g; $err =~ s/ $//; print "ERR $id $err\\n"; }',
  '  else { print "OK $id\\n"; }',
  '}',
].join(' ')
let launchdPid = 0
let launchdPidLookup = null
let touchQueue = Promise.resolve()
let touchPending = 0
let touchCount = 0
let touchLastAt = 0
let touchLastError = ''
let touchLastDetail = ''
let touchFirstOk = false
let touchDaemon = null
let touchDaemonStarting = null
let hidSeq = 0
const hidPending = new Map()
// Guest liveness monitor (restore mode). A restored VM's host process and
// heartbeats can stay alive while the guest kernel/9p is wedged; probe the
// guest shell periodically so /health never claims "ok" for a frozen guest.
let guestAlive = true
let guestProbing = false
let guestProbeMs = 0
let guestLastOkAt = 0
let guestLastFailAt = 0
let guestLastError = ''
let guestFails = 0
async function probeGuestLiveness() {
  if (guestProbing) return
  guestProbing = true
  const t0 = Date.now()
  let timer
  try {
    const r = await Promise.race([
      vm.exec('/bin/sh', ['-c', 'cat /proc/uptime'], { timeout: 3500 }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('guest probe timeout')), 3500) }),
    ])
    clearTimeout(timer)
    if (!r || r.exitCode !== 0) throw new Error('guest probe exit=' + (r ? r.exitCode : 'null'))
    guestAlive = true
    guestFails = 0
    guestLastOkAt = Date.now()
    guestProbeMs = Date.now() - t0
    guestLastError = ''
  } catch (e) {
    clearTimeout(timer)
    guestFails++
    guestLastFailAt = Date.now()
    guestLastError = String(e?.message ?? e)
    if (guestFails >= 2) guestAlive = false
  } finally {
    guestProbing = false
  }
}
function workFlag(name) {
  try { return fs.existsSync(path.join(work, name)) } catch { return false }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function appLogLine(line) {
  await runHid(`applog ${line}`, `applog ${line.slice(0, 24)}`, 3000)
}
async function injectAppBack(mode = 'swipe') {
  const lines = []
  if (mode === 'tap') {
    // Settings navigation-bar back button (left side of the nav bar, points 402x874).
    lines.push('down 0.075 0.105', 'up 0.075 0.105')
  } else {
    // Left-edge interactive pop gesture.
    lines.push('down 0.012 0.52')
    for (const x of [0.03, 0.07, 0.13, 0.21, 0.30, 0.40, 0.48]) lines.push(`move ${x.toFixed(5)} 0.52000`)
    lines.push('up 0.48000 0.52000')
  }
  for (let i = 0; i < lines.length; i++) {
    await appLogLine(lines[i])
    await sleep(mode === 'tap' ? 80 : 22)
  }
}

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}
function httpError(status, message) {
  const e = new Error(message)
  e.status = status
  return e
}
async function lookupLaunchdPid() {
  const r = await vm.exec('/bin/sh', ['-c',
    'for q in $(pgrep -x mldr); do c=$(cat /proc/$q/cmdline 2>/dev/null | tr "\\0" " "); case "$c" in /Volumes/SystemRoot/runtime/sbin/launchd_sim*) echo $q; break;; esac; done',
  ], { timeout: 5000 })
  const pid = Number((r.stdout || '').trim().split(/\s+/)[0] || 0)
  if (r.exitCode !== 0 || !pid)
    throw new Error(`launchd_sim pid not found (exit=${r.exitCode} stdout=${(r.stdout || '').trim()} stderr=${(r.stderr || '').trim().slice(0, 160)})`)
  launchdPid = pid
  return pid
}
function findLaunchdPid() {
  if (launchdPid) return Promise.resolve(launchdPid)
  if (!launchdPidLookup) launchdPidLookup = lookupLaunchdPid().finally(() => { launchdPidLookup = null })
  return launchdPidLookup
}
function rejectPendingHid(reason) {
  for (const [id, pending] of hidPending) {
    hidPending.delete(id)
    clearTimeout(pending.timer)
    pending.reject(new Error(reason))
  }
}
function clearTouchDaemon(daemon, reason) {
  if (touchDaemon !== daemon) return
  touchDaemon = null
  rejectPendingHid('touch daemon unavailable: ' + reason)
}
async function startTouchDaemon() {
  const pid = await findLaunchdPid()
  const sub = await vm.spawn('/usr/bin/nsenter', ['-t', String(pid), '-m', '--', '/usr/bin/perl', '-e', PERL_DAEMON, TOUCH_SOCKET], { pty: false, user: 'root' })
  const decoder = new TextDecoder()
  const stdinWriter = sub.stdin.getWriter()
  const daemon = { sub, stdinWriter, launchdPid: pid }
  touchDaemon = daemon
  // stdout: one response line (OK/ERR <id>) per request.
  ;(async () => {
    let buf = ''
    try {
      const reader = sub.stdout.getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          const m = /^(OK|ERR)\s+(\d+)(?:\s+(.*))?$/.exec(line)
          if (!m) {
            if (line && process.env.LIVE_TOUCH_DEBUG === '1') console.log(`TOUCH_DAEMON_STDOUT ${line.slice(0, 200)}`)
            continue
          }
          const id = Number(m[2])
          const pending = hidPending.get(id)
          if (!pending) continue
          hidPending.delete(id)
          clearTimeout(pending.timer)
          if (m[1] === 'OK') pending.resolve()
          else {
            const err = new Error(m[3] || 'simhid error')
            err.hidError = true
            pending.reject(err)
          }
        }
      }
      clearTouchDaemon(daemon, 'stdout EOF')
    } catch (e) {
      clearTouchDaemon(daemon, 'stdout ' + (e?.message ?? e))
    }
  })()
  // stderr: diagnostics (the daemon's ready line and any module/runtime errors).
  ;(async () => {
    let buf = ''
    try {
      const reader = sub.stderr.getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          touchLastDetail = line.slice(0, 300)
          if (process.env.LIVE_TOUCH_DEBUG === '1') console.log(`TOUCH_DAEMON_STDERR ${line.slice(0, 300)}`)
        }
      }
    } catch {}
  })()
  sub.ended.then((end) => {
    if (process.env.LIVE_TOUCH_DEBUG === '1') console.log(`TOUCH_DAEMON_ENDED ${JSON.stringify(end)}`)
    clearTouchDaemon(daemon, 'ended ' + JSON.stringify(end))
  }, (e) => {
    console.log(`TOUCH_DAEMON_END_ERR ${e?.message ?? e}`)
    clearTouchDaemon(daemon, 'ended error')
  })
  touchLastDetail = `daemon guestPid=${sub.pid} launchdPid=${pid}`
  console.log(`TOUCH_DAEMON_READY guestPid=${sub.pid} launchdPid=${pid}`)
  return daemon
}
function getTouchDaemon() {
  if (touchDaemon) return Promise.resolve(touchDaemon)
  if (!touchDaemonStarting) touchDaemonStarting = startTouchDaemon().finally(() => { touchDaemonStarting = null })
  return touchDaemonStarting
}
async function killTouchDaemon(daemon) {
  if (touchDaemon === daemon) {
    touchDaemon = null
    rejectPendingHid('touch daemon restarted')
  }
  try { await daemon.stdinWriter.close() } catch {}
  try { daemon.sub.kill('SIGKILL') } catch {}
}
async function daemonCommand(commandLine, label, timeoutMs) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let daemon
    try {
      daemon = await getTouchDaemon()
    } catch (e) {
      launchdPid = 0
      if (attempt === 0) continue
      throw new Error('touch daemon start failed: ' + (e?.message ?? e))
    }
    const id = ++hidSeq
    const started = Date.now()
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hidPending.delete(id)
          reject(new Error(`hid daemon timeout after ${timeoutMs}ms`))
        }, timeoutMs)
        hidPending.set(id, { resolve, reject, timer })
        daemon.stdinWriter.write(id + ' ' + commandLine + '\n').catch((e) => {
          if (hidPending.has(id)) {
            hidPending.delete(id)
            clearTimeout(timer)
            reject(new Error('hid daemon write failed: ' + (e?.message ?? e)))
          }
        })
      })
      touchLastDetail = `${label} "${commandLine}" ms=${Date.now() - started}`
      return
    } catch (e) {
      touchLastDetail = `${label} failed ms=${Date.now() - started}: ${e?.message ?? e}`
      if (process.env.LIVE_TOUCH_DEBUG === '1') console.log(`TOUCH_DAEMON_CMD_ERR ${touchLastDetail}`)
      if (e?.hidError) throw e
      await killTouchDaemon(daemon)
      if (attempt === 0) continue
      throw e
    }
  }
}
function runHid(commandLine, label, timeoutMs = 5000) {
  touchPending++
  const job = touchQueue.then(() => daemonCommand(commandLine, label, timeoutMs))
  touchQueue = job.catch(() => {})
  return job.finally(() => { touchPending-- })
}
function readRequestBody(req, limit = 32768) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(httpError(413, 'request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}
async function handleBridgeRequest(req, res) {
  const url = new URL(req.url || '/', 'http://localhost')
  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, {
      ok: true, kind: 'simuweb-touch-bridge', restored: !!restoreSnap, pid: process.pid,
      launchdPid: launchdPid || null, pending: touchPending, count: touchCount,
      daemon: touchDaemon ? { guestPid: touchDaemon.sub.pid, launchdPid: touchDaemon.launchdPid } : null,
      daemonStarting: !!touchDaemonStarting,
      lastAt: touchLastAt, lastError: touchLastError, lastDetail: touchLastDetail,
      appFocus: workFlag('app-focus'),
      appBooting: workFlag('app-booting'),
      appReady: workFlag('app-ready'),
      guestAlive, guestFails, guestProbeMs, guestLastOkAt, guestLastFailAt, guestLastError,
      now: Date.now(),
    })
    return
  }
  if (process.env.LIVE_TOUCH_DEBUG === '1' && req.method === 'POST' && url.pathname === '/debug/exec') {
    try {
      const raw = await readRequestBody(req, 131072)
      const body = raw.trim() ? JSON.parse(raw) : {}
      const command = String(body.cmd || '')
      if (!command) throw httpError(400, 'cmd required')
      const sec = Math.min(180, Math.max(1, Number(body.timeoutSec || 6)))
      const t0 = Date.now()
      const r = await vm.exec('/bin/sh', ['-c', `timeout -s KILL ${sec} /bin/sh -c ${shQuote(command)}`], { timeout: (sec + 5) * 1000 })
      sendJson(res, 200, { ok: true, ms: Date.now() - t0, exitCode: r.exitCode, signal: r.signal, stdout: r.stdout, stderr: r.stderr })
    } catch (e) {
      sendJson(res, e?.status || 502, { ok: false, error: String(e?.message ?? e) })
    }
    return
  }
  if (req.method !== 'POST' || (url.pathname !== '/touch' && url.pathname !== '/button')) {
    sendJson(res, 404, { ok: false, error: 'not found' })
    return
  }
  let status = 502
  try {
    let body = {}
    const raw = await readRequestBody(req)
    if (raw.trim()) {
      try { body = JSON.parse(raw) } catch { throw httpError(400, 'invalid JSON') }
    }
    if (url.pathname === '/touch') {
      const phase = String(body.phase || '')
      if (!['down', 'move', 'up'].includes(phase))
        throw httpError(400, 'phase must be down, move or up')
      const numbers = [body.x, body.y].map((v) => Number(v))
      if (numbers.some((v) => !Number.isFinite(v)))
        throw httpError(400, 'x and y must be finite normalized coordinates')
      const [x, y] = numbers.map((v) => Math.min(1, Math.max(0, v)))
      if (fs.existsSync(path.join(work, 'app-focus'))) {
        const appLine = `${phase} ${x.toFixed(5)} ${y.toFixed(5)}`
        await appLogLine(appLine)
        touchCount++
        touchLastAt = Date.now()
        touchLastError = ''
        touchLastDetail = `app ${appLine}`
        const ready = workFlag('app-ready')
        sendJson(res, 200, { ok: true, line: `app ${appLine}`, app: true, ready, warming: !ready })
        return
      }
      if (fs.existsSync(path.join(work, 'app-booting'))) {
        touchCount++
        touchLastAt = Date.now()
        touchLastError = ''
        touchLastDetail = `ignored(boot) ${phase} ${x.toFixed(5)} ${y.toFixed(5)}`
        sendJson(res, 200, { ok: true, ignored: true, reason: 'booting', line: `ignored ${phase} ${x.toFixed(5)} ${y.toFixed(5)}` })
        return
      }
      let line = `touch ${phase} ${x.toFixed(5)} ${y.toFixed(5)}`
      if (body.edge !== undefined && body.edge !== null && body.edge !== '') {
        const edge = String(body.edge)
        if (!['top', 'left', 'bottom', 'right', 'none'].includes(edge))
          throw httpError(400, 'edge must be top, left, bottom, right or none')
        line += ` ${edge}`
      }
      await runHid(line, `touch ${phase}`, 5000)
      touchCount++
      touchLastAt = Date.now()
      touchLastError = ''
      // Tapping the Settings icon on the (static) Home Screen while the app is
      // not focused: mark app-booting after the release so extra clicks are
      // ignored until the app resumes/relaunches and appshim clears the marker.
      if (phase === 'up' && Math.abs(x - 0.846) < 0.055 && Math.abs(y - 0.479) < 0.065) {
        try {
          if (!fs.existsSync(path.join(work, 'app-ready'))) fs.writeFileSync(path.join(work, 'app-booting'), '')
        } catch {}
      }
      if (!touchFirstOk) {
        touchFirstOk = true
        console.log(`TOUCH_BRIDGE_FIRST_OK ${line}`)
      }
      sendJson(res, 200, { ok: true, line })
      return
    }
    const name = String(body.name || '')
    if (!['home', 'lock', 'side', 'volup', 'voldown', 'siri', 'action', 'wallet', 'playpause', 'tv', 'select', 'menu', 'back', 'mute'].includes(name))
      throw httpError(400, 'unsupported button name')
    if (name === 'home') {
      if (fs.existsSync(path.join(work, 'app-booting'))) { sendJson(res, 200, { ok: true, ignored: true, reason: 'booting' }); return }
      try { fs.rmSync(path.join(work, 'app-focus'), { force: true }) } catch {}
      try { fs.rmSync(path.join(work, 'app-ready'), { force: true }) } catch {}
    }
    if (name === 'back') {
      if (!fs.existsSync(path.join(work, 'app-focus'))) {
        sendJson(res, 200, { ok: true, ignored: true, reason: 'no app focused' })
        return
      }
      const mode = body.mode === 'tap' ? 'tap' : 'swipe'
      await injectAppBack(mode)
      touchCount++
      touchLastAt = Date.now()
      touchLastError = ''
      touchLastDetail = `back(${mode})`
      sendJson(res, 200, { ok: true, back: true, mode })
      return
    }
    const hold = Math.min(5000, Math.max(0, Number(body.holdMs ?? 100)))
    if (!Number.isFinite(hold)) throw httpError(400, 'holdMs must be a number')
    const holdMs = Math.round(hold)
    await runHid(`press ${name} ${holdMs}`, `button ${name}`, holdMs + 5000)
    touchCount++
    touchLastAt = Date.now()
    touchLastError = ''
    if (!touchFirstOk) {
      touchFirstOk = true
      console.log(`TOUCH_BRIDGE_FIRST_OK button ${name}`)
    }
    sendJson(res, 200, { ok: true })
    return
  } catch (e) {
    status = e?.status || 502
    touchLastError = String(e?.message ?? e)
    console.error(`TOUCH_BRIDGE_ERR ${touchLastError}`)
    sendJson(res, status, { ok: false, error: touchLastError })
  }
}
async function logTouchBridgeDiag() {
  try {
    const pid = await findLaunchdPid()
    const cmd = `sudo -n nsenter -t ${pid} -m -- sh -c 'ls -l ${TOUCH_SOCKET} 2>&1; ps -eo pid,comm,args | grep -E "backboardd|SpringBoard" | grep -v grep | cut -c1-140 | head -4'`
    const r = await vm.exec('/bin/sh', ['-c', cmd], { timeout: 8000 })
    const info = ((r.stdout || '') + ' ' + (r.stderr || '')).trim().replace(/\s+/g, ' ').slice(0, 500)
    console.log(`TOUCH_BRIDGE_DIAG pid=${pid} exit=${r.exitCode} ${info}`)
  } catch (e) {
    console.error(`TOUCH_BRIDGE_DIAG_ERR ${e?.message ?? e}`)
  }
}
function startTouchBridge() {
  if (process.env.LIVE_TOUCH_BRIDGE === '0') return null
  const port = Number(process.env.LIVE_TOUCH_PORT || 5191)
  const host = process.env.LIVE_TOUCH_HOST || '127.0.0.1'
  const server = http.createServer((req, res) => {
    handleBridgeRequest(req, res).catch((e) => {
      touchLastError = String(e?.message ?? e)
      try { sendJson(res, 500, { ok: false, error: touchLastError }) } catch {}
    })
  })
  server.listen(port, host, () => {
    console.log(`TOUCH_BRIDGE_READY http://${host}:${port}`)
    if (process.env.LIVE_TOUCH_DEBUG === '1') void logTouchBridgeDiag()
  })
  server.on('error', (e) => console.error(`TOUCH_BRIDGE_LISTEN_ERR ${e?.message ?? e}`))
  return server
}

if (restoreSnap) {
  console.error(`SNAPSHOT_RESTORE_READY total_ms=${Date.now() - restoreLoadT0}`)
  startTouchBridge()
  if (process.env.LIVE_TOUCH_BRIDGE !== '0')
    getTouchDaemon().catch((e) => console.error(`TOUCH_DAEMON_START_ERR ${e?.message ?? e}`))
  if (process.env.LIVE_GUEST_WATCH !== '0') {
    probeGuestLiveness()
    setInterval(() => { void probeGuestLiveness() }, 2500)
  }
  if (process.env.LIVE_RESTORE_PROBE) {
    vm.exec('/bin/sh', ['-c', process.env.LIVE_RESTORE_PROBE_CMD || 'echo RESTORE_PROBE_OK; cat /proc/uptime; ps -ef | head -5'], { timeout: 5000 }).then((r) => {
      console.log(`SNAPSHOT_RESTORE_PROBE exit=${r.exitCode} stdout=${(r.stdout || '').slice(0, 600)} stderr=${(r.stderr || '').slice(0, 300)}`)
    }, (e) => console.log(`SNAPSHOT_RESTORE_PROBE_ERR ${e?.message ?? e}`))
  } else {
    // Nudge the resumed guest: a tiny vsock/kwtty request also confirms the
    // restored host-side transport is attached. Harmless if tasks already run.
    vm.exec('/bin/sh', ['-c', ':'], { timeout: 5000 }).then((r) => {
      console.log(`SNAPSHOT_RESTORE_WAKE exit=${r.exitCode}`)
    }, (e) => console.log(`SNAPSHOT_RESTORE_WAKE_ERR ${e?.message ?? e}`))
  }
  const hb = setInterval(() => {
    try {
      fs.writeFileSync(logPath, text)
      const st = vm.stats()
      console.log(`SNAPSHOT_RESTORE_HEARTBEAT t=${new Date().toISOString()} uptimeMs=${Math.round(st.uptimeMs ?? 0)}`)
    } catch (e) {
      console.log(`SNAPSHOT_RESTORE_HEARTBEAT_ERR ${e?.message ?? e}`)
    }
  }, 30000)
  vm.exited.then((res) => {
    console.log(`SNAPSHOT_RESTORE_EXIT ${JSON.stringify(res)}`)
    try { fs.writeFileSync(logPath, text) } catch {}
    clearInterval(hb)
    process.exit(0)
  }, (e) => {
    console.log(`SNAPSHOT_RESTORE_EXIT_ERR ${e?.message ?? e}`)
    try { fs.writeFileSync(logPath, text) } catch {}
    clearInterval(hb)
    process.exit(1)
  })
  const snapshotSaveRestore = process.env.LIVE_SNAPSHOT_SAVE
  if (snapshotSaveRestore) {
    const trigger = process.env.LIVE_SNAPSHOT_TRIGGER || path.join(work, 'snapshot-trigger')
    console.log(`SNAPSHOT_SAVE_WAIT trigger=${trigger}`)
    while (!fs.existsSync(trigger)) await new Promise((r) => setTimeout(r, 500))
    if (m2wHost.g) { for (let i = 0; i < 200; i++) { try { await m2wHost.g.idle?.(); } catch {} if (!m2wHost.g.busy?.()) break; await new Promise((r) => setTimeout(r, 50)); } }
    console.log(`SNAPSHOT_SAVE_TRIGGERED t=${new Date().toISOString()}`)
    const t0 = Date.now()
    let savedBytes = 0
    let lastErr = null
    let saved = false
    for (let attempt = 1; attempt <= 20 && !saved; attempt++) {
      try {
        const snap = await vm.snapshot({
          commit: async (s, signal) => {
            const tc = Date.now()
            if (m2wHost.g) await saveM2wState(process.env.LIVE_M2W_STATE || (snapshotSaveRestore + '.m2wgpu'))
            const enc = encodeSnapshot(s)
            console.log(`SNAPSHOT_ENCODE bytes=${enc.length} ms=${Date.now() - tc} total_ms=${Date.now() - t0}`)
            const tmp = snapshotSaveRestore + '.tmp'
            const fd = fs.openSync(tmp, 'w')
            try {
              let off = 0
              const step = 64 * 1024 * 1024
              while (off < enc.length) {
                const n = fs.writeSync(fd, enc, off, Math.min(step, enc.length - off))
                if (!(n > 0)) throw new Error('short snapshot write')
                off += n
              }
              fs.fsyncSync(fd)
            } finally { fs.closeSync(fd) }
            fs.renameSync(tmp, snapshotSaveRestore)
            savedBytes = enc.length
            console.log(`SNAPSHOT_COMMIT_WRITTEN path=${snapshotSaveRestore} bytes=${savedBytes} ms=${Date.now() - tc} total_ms=${Date.now() - t0}`)
          },
          commitTimeoutMs: Number(process.env.LIVE_SNAPSHOT_COMMIT_MS || 600000),
        })
        saved = true
        console.log(`SNAPSHOT_SAVE_DONE bytes=${savedBytes} total_ms=${Date.now() - t0} resolved=${!!snap}`)
      } catch (e) {
        lastErr = e
        console.log(`SNAPSHOT_SAVE_ATTEMPT_ERR attempt=${attempt} ${e?.message ?? e}`)
        await new Promise((r) => setTimeout(r, 500))
      }
    }
    if (!saved) {
      console.log(`SNAPSHOT_SAVE_FAIL ${lastErr?.stack ?? lastErr}`)
      try { fs.writeFileSync(logPath, text) } catch {}
      process.exit(3)
    }
    try { fs.writeFileSync(logPath, text) } catch {}
    process.exit(0)
  }
  await new Promise(() => {})
}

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
// Detach the boot stack into its own session (no controlling vsock pty): a
// warm-VM restore resets vsock connections, and a shared pty hangup would
// SIGHUP every mldr/SpringBoard process. setsid + </dev/null keeps the real
// simulator stack alive across restore.
const boot = process.env.LIVE_CORE
  ? `setsid sudo -n sh -c '${coreBoot}' > ${consolePath} 2>&1 < /dev/null`
  : `setsid sudo -n ${bootCmd} > ${consolePath} 2>&1 < /dev/null`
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
      process.env.LIVE_M2W === '1'
        ? 'sudo -n nsenter -t $p -m -- sh -c \'setsid env M2W_ARENA_MB=' + (process.env.LIVE_M2W_ARENA_MB || '128') + ' /work/m2w/m2w_server /dev/shm/mtlvk.sock >>/work/gpu/a64/mtlvk.log 2>&1 </dev/null & echo "M2W-STARTED=$!"\'; echo "MTLVK-RC=$?";'
        : 'sudo -n nsenter -t $p -m -- env MTLVK_BASE=/work/gpu/a64 MTLVK_SOCKET=/dev/shm/mtlvk.sock MTLVK_IDLE_EXIT=' + (process.env.LIVE_MTLVK_IDLE_EXIT || '7200') + mtlvkLogEnv + ' nice -n -20 /work/gpu/a64/start-mtlvk; echo "MTLVK-RC=$?";',
      'for i in $(seq 1 900); do grep -q "listening" /work/gpu/a64/mtlvk.log 2>/dev/null && break; sleep 0.2; done;',
      'echo "MTLVK-LISTENING $(date)";',
      'sudo -n nsenter -t $p -m -- ls -l /dev/shm/mtlvk.sock /work/scratch/mtlvk.sock /Volumes/SystemRoot/work/scratch/mtlvk.sock 2>&1;',
      'mh=""; for i in $(seq 1 40); do mh=""; for q in $(pgrep -x mldr); do c=$(sudo -n cat /proc/$q/cmdline 2>/dev/null | tr "\\0" " "); case "$c" in */metalhostd*) mh=$q;; esac; done; [ -n "$mh" ] && break; sleep 1; done;',
      'echo "MH-PID=$mh";',
      process.env.LIVE_M2W === '1'
        ? 'if [ -n "$mh" ] && ! grep -aq "metalhostd connected" /work/gpu/a64/mtlvk.log; then sudo -n kill $mh; echo "MH-KILLED=$mh $(date)"; sleep 12; fi;'
        : 'if [ -n "$mh" ]; then sudo -n kill $mh; echo "MH-KILLED=$mh $(date)"; sleep 12; echo "-- mtlvk conn after restart"; grep -a "conn" /work/gpu/a64/mtlvk.log | tail -3; fi;',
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

const snapshotSave = process.env.LIVE_SNAPSHOT_SAVE
if (snapshotSave) {
  const trigger = process.env.LIVE_SNAPSHOT_TRIGGER || path.join(work, 'snapshot-trigger')
  const execPromise = vm.exec('/bin/sh', ['-c', script])
  execPromise.then((out) => {
    console.log(`LIVE_NODE_SAVE_EXEC_ENDED exit=${out.exitCode} signal=${out.signal}`)
  }, (e) => {
    console.log(`LIVE_NODE_SAVE_EXEC_ERR ${e?.message ?? e}`)
  })
  console.log(`SNAPSHOT_SAVE_WAIT trigger=${trigger}`)
  while (!fs.existsSync(trigger)) await new Promise((r) => setTimeout(r, 100))
  if (m2wHost.g) { for (let i = 0; i < 200; i++) { try { await m2wHost.g.idle?.(); } catch {} if (!m2wHost.g.busy?.()) break; await new Promise((r) => setTimeout(r, 50)); } }
  console.log(`SNAPSHOT_SAVE_TRIGGERED t=${new Date().toISOString()}`)
  const t0 = Date.now()
  let savedBytes = 0
  try {
    const snap = await vm.snapshot({
      commit: async (s, signal) => {
        const tc = Date.now()
        if (m2wHost.g) await saveM2wState(process.env.LIVE_M2W_STATE || (snapshotSave + '.m2wgpu'))
        const enc = encodeSnapshot(s)
        console.log(`SNAPSHOT_ENCODE bytes=${enc.length} ms=${Date.now() - tc} total_ms=${Date.now() - t0}`)
        const tmp = snapshotSave + '.tmp'
        const fd = fs.openSync(tmp, 'w')
        try {
          let off = 0
          const step = 64 * 1024 * 1024
          while (off < enc.length) {
            const n = fs.writeSync(fd, enc, off, Math.min(step, enc.length - off))
            if (!(n > 0)) throw new Error('short snapshot write')
            off += n
          }
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        fs.renameSync(tmp, snapshotSave)
        savedBytes = enc.length
        console.log(`SNAPSHOT_COMMIT_WRITTEN path=${snapshotSave} bytes=${savedBytes} ms=${Date.now() - tc} total_ms=${Date.now() - t0}`)
      },
      commitTimeoutMs: Number(process.env.LIVE_SNAPSHOT_COMMIT_MS || 600000),
    })
    console.log(`SNAPSHOT_SAVE_DONE bytes=${savedBytes} total_ms=${Date.now() - t0} resolved=${!!snap}`)
    try { fs.writeFileSync(logPath, text) } catch {}
    process.exit(0)
  } catch (e) {
    console.log(`SNAPSHOT_SAVE_FAIL ${e?.stack ?? e}`)
    try { fs.writeFileSync(logPath, text) } catch {}
    process.exit(3)
  }
}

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
