#!/usr/bin/env node
// Demo-app runner: restores the warm simulator snapshot and launches an
// arbitrary simulator .app bundle through the real SpringBoard/FrontBoard
// launch path by bind-mounting its executable into the Preferences slot inside
// launchd_sim's mount namespace. Real scene lifecycle, real Metal stack
// (metalhostd/mtlvk), real touches and appshim frame capture stay intact.
//
// Usage: node scripts/demo-app-runner.mjs --app path/to/MyApp.app [--name "My App"]
//        [--work DIR] [--no-viewer] [--keep-running]
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--app') out.app = argv[++i]
    else if (a === '--name') out.name = argv[++i]
    else if (a === '--work') out.work = argv[++i]
    else if (a === '--executable') out.executable = argv[++i]
    else if (a === '--no-viewer') out.noViewer = true
    else if (a === '--keep-running') out.keepRunning = true
    else if (a === '--timeout-sec') out.timeoutSec = Number(argv[++i])
  }
  return out
}
const opts = parseArgs(process.argv.slice(2))
if (!opts.app) { console.error('usage: node scripts/demo-app-runner.mjs --app path/to/MyApp.app [--name Name]'); process.exit(2) }
const APP_SRC = path.resolve(opts.app)
const WORK = opts.work || process.env.LIVE_WORK || '/tmp/opencode/simuweb-smp4'
const SNAPSHOT = process.env.LIVE_SNAPSHOT || '/tmp/opencode/warm-home-snapshot-smp4v15.snap'
const CACHE = process.env.LIVE_CACHE_IMG || '/tmp/opencode/cache-smp4v15.img'
const CPUS = process.env.LIVE_CPUS || '4'
const RUNTIME = process.env.SIMUWEB_RUNTIME_ROOT || '/tmp/opencode/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot'
const BRIDGE_PORT = Number(process.env.LIVE_TOUCH_PORT || 5191)
const VIEWER_PORT = Number(process.env.VIEWER_PORT || 5190)
const BRIDGE = `http://127.0.0.1:${BRIDGE_PORT}`
const VIEWER = `http://127.0.0.1:${VIEWER_PORT}`
const STATE_FILE = path.join(WORK, 'controller-state.json')
const HOST_PID_FILE = '/tmp/opencode/demo-host.pid'
const HOST_LOG = '/tmp/opencode/demo-host.log'
const GUEST_LOG = '/tmp/opencode/demo-guest.log'
const VIEWER_PID_FILE = '/tmp/opencode/demo-viewer.pid'
const SETTINGS_ICON = { x: 0.846, y: 0.479 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function log(...a) { console.log(new Date().toISOString(), ...a) }
function fileExists(p) { try { return fs.existsSync(p) } catch { return false } }
function workPath(name) { return path.join(WORK, name) }
function flag(name) { return fileExists(workPath(name)) }
function setFlag(name) { try { const fd = fs.openSync(workPath(name), 'w'); fs.closeSync(fd) } catch {} }
function rmFlag(name) { try { fs.rmSync(workPath(name), { force: true }) } catch {} }
function fileStat(name) { try { return fs.statSync(workPath(name)) } catch { return null } }
function readText(p) { try { return fs.readFileSync(p, 'utf8') } catch { return '' } }

const state = {
  version: 2, phase: 'starting', detail: 'initializing demo runner', since: Date.now(), updatedAt: Date.now(),
  generation: 0, restarts: 0, hostPid: null, work: WORK, readyAt: 0, metrics: {}, live: null, history: [],
  controllerPid: process.pid, appName: opts.name || path.basename(APP_SRC, '.app'), demoApp: true,
}
function writeState() {
  try {
    state.updatedAt = Date.now()
    const tmp = STATE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state))
    fs.renameSync(tmp, STATE_FILE)
  } catch {}
}
function setPhase(phase, detail) {
  state.phase = phase
  if (detail !== undefined) state.detail = detail
  state.since = Date.now()
  log(`PHASE ${phase} ${state.detail}`)
  writeState()
}

async function fetchJson(url, timeoutMs = 1500, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, ok: res.ok, json, text }
}
async function getHealth(timeoutMs = 1500) { try { return (await fetchJson(BRIDGE + '/health', timeoutMs)).json } catch { return null } }
async function dex(cmd, timeoutSec = 6, totalMs = (timeoutSec + 4) * 1000) {
  try {
    const r = await fetchJson(BRIDGE + '/debug/exec', totalMs, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cmd, timeoutSec }),
    })
    return r.json || { ok: false, error: `http ${r.status}: ${r.text.slice(0, 160)}` }
  } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
}
async function postTouch(phase, x, y) {
  return (await fetchJson(BRIDGE + '/touch', 8000, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phase, x, y }),
  })).json
}

// ---------------- app staging ----------------
function readPlistString(plistPath, key) {
  try {
    const r = spawnSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plistPath], { encoding: 'utf8' })
    return (r.stdout || '').trim()
  } catch { return '' }
}
function stageApp() {
  const destRoot = workPath('demo-app')
  fs.rmSync(destRoot, { recursive: true, force: true })
  fs.mkdirSync(destRoot, { recursive: true })
  const bundleName = path.basename(APP_SRC)
  const dest = path.join(destRoot, bundleName)
  fs.cpSync(APP_SRC, dest, { recursive: true })
  const plist = path.join(dest, 'Info.plist')
  const exeName = opts.executable || readPlistString(plist, 'CFBundleExecutable') || path.basename(dest, '.app')
  const exe = path.join(dest, exeName)
  if (!fs.existsSync(exe)) throw new Error(`executable not found: ${exe} (plist executable=${exeName})`)
  try { fs.chmodSync(exe, 0o755) } catch {}
  const guestExe = `/work/demo-app/${bundleName}/${exeName}`
  state.appName = opts.name || readPlistString(plist, 'CFBundleDisplayName') || readPlistString(plist, 'CFBundleName') || path.basename(bundleName, '.app')
  log(`STAGED app=${bundleName} exe=${guestExe} name=${state.appName}`)
  return { guestExe, bundleName }
}

// ---------------- work prep + guest scripts ----------------
function prepWork() {
  fs.mkdirSync(WORK, { recursive: true })
  // Pre-patch dyld_sim's 3 LDAPR sites (to LDAR) so newly spawned apps never
  // trap into darlingserver's SIGILL emulation for them. Bind-mounted over
  // /runtime/usr/lib/dyld_sim inside launchd_sim's namespace below.
  try {
    const sim = Buffer.from(fs.readFileSync(path.join(RUNTIME, 'usr/lib/dyld_sim')))
    for (const [off, oldw, neww] of [[0x190b8, 0xf8bfc109, 0xc8dffd09], [0x190c4, 0xf8bfc129, 0xc8dffd29], [0x1911c, 0xf8bfc108, 0xc8dffd08]]) {
      const cur = sim.readUInt32LE(off)
      if (cur === oldw) sim.writeUInt32LE(neww, off)
      else if (cur !== neww) throw new Error('unexpected word at dyld_sim+' + off.toString(16) + ': ' + cur.toString(16))
    }
    fs.writeFileSync(workPath('dyld_sim.ldar'), sim)
  } catch (e) { console.error('DYLD_SIM_PATCH_ERR ' + e.message) }
  setFlag('app-booting')
  for (const f of ['app-frame.png', 'app-frame.tmp.png', 'app-touch.log', 'app-focus', 'app-ready', 'app-focus.wake',
    'app-self-rendered', 'apperr.log', 'appout.log', 'app-heartbeat', 'app-capcfg', 'swprobe24.log', 'swprobe24.sig.log',
    'present_v14.log', 'memguard.log', 'watchdog.log', 'nicepref.log']) rmFlag(f)
  for (const f of fs.readdirSync(WORK)) {
    if (/^springboard\.stderr\..*\.log$/.test(f)) { try { fs.truncateSync(workPath(f), 0) } catch {} }
    if (/^(do-home-|do-kill-icons)/.test(f)) { try { fs.rmSync(workPath(f), { force: true }) } catch {} }
  }
  try {
    const hp = path.join(REPO, 'artifacts/live-interactive-home-2026-12-18.png')
    if (fs.existsSync(hp)) fs.copyFileSync(hp, workPath('home-frame.png'))
  } catch {}
  for (const name of ['oomguard.sh', 'memguard.sh', 'watchdog.sh', 'nicepref.sh', 'quiesce.sh', 'tbihook.bin', 'patchtbi.pl', 'patchfile.pl', 'patchudot.pl', 'patchallmldr.sh', 'fixudot_once', 'fixudot-watch.sh', 'fixldapr2', 'ldapr-sites.txt']) {
    try {
      fs.copyFileSync(path.join(REPO, 'scripts/live-guest', name), workPath(name))
      fs.chmodSync(workPath(name), 0o755)
    } catch {}
  }
  // ensure the injected dylibs exist/deployed
  for (const f of ['appshim.dylib', 'swprobe24.dylib', 'run-app-simenv.sh', 'simfb.ring']) {
    if (!fileExists(workPath(f))) {
      if (f === 'appshim.dylib' || f === 'swprobe24.dylib') {
        const r = spawnSync(path.join(REPO, 'scripts/build-live-dylibs.sh'), ['--deploy', WORK], { cwd: REPO, stdio: 'inherit' })
        if (r.status !== 0) throw new Error('dylib deploy failed')
      }
    }
  }
}

function killPidFile(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim())
    if (pid > 1 && pid !== process.pid) {
      try { process.kill(-pid, 'SIGKILL') } catch {}
      try { process.kill(pid, 'SIGKILL') } catch {}
      log(`KILLED pid ${pid} from ${file}`)
    }
  } catch {}
  try { fs.rmSync(file, { force: true }) } catch {}
}

const RB_PATCH_PERL = `no warnings 'portable'; use strict; use warnings; use Fcntl;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next;
  local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd;
  $cmd =~ s/\\0/ /g;
  if ($cmd =~ m{/usr/libexec/runningboardd}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no runningboardd\\n" unless $pid;
open(my $m, "<", "/proc/$pid/maps") or die "maps: $!\\n";
my $base;
while (<$m>) { if (m{^([0-9a-f]+)-[0-9a-f]+ r-xp .*RunningBoard\\.framework/RunningBoard$}) { $base = hex($1); last; } }
close $m; die "no RB base\\n" unless $base; printf "pid=%d base=0x%x\\n", $pid, $base;
my $addr = $base + 0x34c4;
sysopen(my $f, "/proc/$pid/mem", O_RDWR) or die "mem: $!\\n";
sysseek($f, $addr, 0) or die "seek: $!\\n";
my $old = ""; my $n = sysread($f, $old, 8); printf "old=%s n=%d\\n", unpack("H*", $old), $n;
sysseek($f, $addr, 0);
my $w = syswrite($f, pack("H*", "20008052c0035fd6"), 8); printf "wrote=%s\\n", defined $w ? $w : "undef";
sysseek($f, $addr, 0);
my $new = ""; sysread($f, $new, 8); printf "new=%s\\n", unpack("H*", $new);
close $f;`
const STOP_HOME_TICK_PERL = `no warnings; use strict; use Fcntl; $|=1;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next;
  local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd;
  $cmd =~ s/\\0/ /g;
  if ($cmd =~ m{SpringBoard\\.app/SpringBoard}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no SpringBoard\\n" unless $pid;
my $addr = 0xc36002c00;
sysopen(my $f, "/proc/$pid/mem", O_RDWR) or die "open: $!\\n";
sysseek($f, $addr, 0) or die "seek: $!\\n";
my $w = syswrite($f, pack("H*", "c0035fd6"), 4);
print "pid=$pid wrote=", (defined $w ? $w : "undef"), "\\n";
close $f;`
const PATCH_KB_PERL = `no warnings; use strict; use Fcntl; $|=1;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next;
  local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd;
  $cmd =~ s/\0/ /g;
  if ($cmd =~ m{SpringBoard\.app/SpringBoard}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no SpringBoard\n" unless $pid;
open(my $m, '<', "/proc/$pid/maps") or die "maps: $!\n";
my $base = 0;
while (<$m>) {
  if (m{^([0-9a-f]+)-[0-9a-f]+ r-xp 00000000 [^ ]+ [^ ]+ +[^ ]*KeyboardArbiter\.framework/KeyboardArbiter$}) { $base = hex($1); last; }
}
close $m;
die "no KeyboardArbiter\n" unless $base;
sysopen(my $f, "/proc/$pid/mem", O_RDWR) or die "open: $!\n";
my @patches = (
  [$base + 0x1e108, "6e1f0094", "1f2003d5"],
  [0x1f0630414, "83d30294", "1f2003d5"],
  [0x1f0630508, "46d30294", "1f2003d5"],
);
my @out;
for my $p (@patches) {
  my ($addr, $old, $new) = @$p;
  sysseek($f, $addr, 0) or die "seek: $!\n";
  my $cur = ''; sysread($f, $cur, 4);
  my $h = unpack("H*", $cur);
  if ($h eq $old) {
    sysseek($f, $addr, 0);
    my $w = syswrite($f, pack("H*", $new), 4);
    push @out, sprintf("0x%x:wrote=%s", $addr, defined $w ? $w : "undef");
  } elsif ($h eq $new) {
    push @out, sprintf("0x%x:already", $addr);
  } else {
    die sprintf("unexpected bytes at 0x%x: %s\n", $addr, $h);
  }
}
print "pid=$pid ", join(" ", @out), "\n";
close $f;`
function buildInjectPerl(dylibName) {
  const pathBytes = Buffer.from('/Volumes/SystemRoot/work/' + dylibName + '\0')
  const pumpBase = 0xc36000000, loaderBase = 0x51b000000
  const entry = pumpBase + 0x2c00, pathAddr = entry + 0x60
  const movz = (rd, imm, shift = 0) => (0xD2800000 | (((shift >>> 4) & 3) << 21) | ((imm & 0xffff) << 5) | rd) >>> 0
  const movk = (rd, imm, shift = 0) => (0xF2800000 | (((shift >>> 4) & 3) << 21) | ((imm & 0xffff) << 5) | rd) >>> 0
  const movImm = (rd, val) => {
    const ins = [movz(rd, val & 0xffff, 0)]
    for (const sh of [16, 32, 48]) { const imm = Math.floor(val / 2 ** sh) & 0xffff; if (imm) ins.push(movk(rd, imm, sh)) }
    return ins
  }
  const code = [0xA9BF7BFD, 0x910003FD]
  code.push(...movImm(0, pathAddr))
  code.push(...movImm(1, 0x102))
  code.push(...movImm(16, loaderBase + 0xf64))
  code.push(0xD63F0200, 0xA8C17BFD, 0xD65F03C0)
  const payload = Buffer.alloc(0x100)
  for (let i = 0; i < code.length; i++) payload.writeUInt32LE(code[i] >>> 0, i * 4)
  pathBytes.copy(payload, 0x60)
  return `no warnings; use strict; use Fcntl; $|=1;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next;
  local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd;
  $cmd =~ s/\\0/ /g;
  if ($cmd =~ m{SpringBoard\\.app/SpringBoard}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no SpringBoard\\n" unless $pid;
print "pid=$pid\\n";
my $addr=hex("${entry.toString(16)}"); my $data=pack("H*","${payload.toString('hex')}");
sysopen(my $f,"/proc/$pid/mem",O_RDWR) or die "open: $!\\n";
sysseek($f,$addr,0) or die "seek: $!\\n";
my $w=syswrite($f,$data,length($data)); print "wrote=",(defined $w?$w:"undef")," errno=$!\\n";
close $f;`
}
const CLEANUP_CMD = `pids=$(ps -eo pid,args | awk '$2 ~ "/(profiled|tccd|ManagedSettingsAgent|systemstatusd|iconservicesagent|loadspringboard|appprotectiond|Spotlight|WidgetRenderer_Default|ActionPrediction|memberd)$" {print $1}' | tr '\\n' ' '); ld=$(ps -eo pid,args | awk '$2 ~ "sbin/launchd_sim$" {print $1; exit}'); sb=$(ps -eo pid,args | awk '$2 ~ "SpringBoard.app/SpringBoard$" {print $1; exit}'); bd=$(ps -eo pid,args | awk '$2 ~ "usr/libexec/backboardd$" {print $1; exit}'); mh=$(ps -eo pid,args | awk '$2 ~ "metalhostd$" {print $1; exit}'); mt=$(ps -eo pid,args | awk '$2 ~ "mtlvk$" {print $1; exit}'); echo "CLEAN_PIDS=$pids LD=$ld SB=$sb"; sudo -n sh -c "kill -9 $pids 2>/dev/null; sleep 2; sh /work/quiesce.sh; for p in $sb $bd $mh $mt $ld; do [ -e /proc/\\$p ] && echo -1000 > /proc/\\$p/oom_score_adj 2>/dev/null; done; pkill -CONT -f 'SpringBoard$' 2>/dev/null; sync; echo 3 > /proc/sys/vm/drop_caches"; sudo -n nsenter -t $ld -m -- rm -f /work/device-a64/data/tmp/simuweb-app-touch.log 2>/dev/null; free -m | head -2`
const LOOPS_CMD = `sudo -n sh -c 'setsid sh /work/oomguard.sh >/dev/null 2>&1 < /dev/null & setsid sh /work/memguard.sh >/dev/null 2>&1 < /dev/null & setsid sh /work/watchdog.sh >/dev/null 2>&1 < /dev/null & setsid sh /work/nicepref.sh >/dev/null 2>&1 < /dev/null & setsid sh /work/fixudot-watch.sh >/work/fixudotd.log 2>&1 < /dev/null &'; sleep 1; ps -eo pid,args | grep -E 'oomguard|memguard|watchdog|nicepref' | grep -v grep`

function spawnHost(gen) {
  killPidFile(HOST_PID_FILE)
  const out = fs.openSync(HOST_LOG, 'w')
  const env = {
    ...process.env,
    SIMUWEB_RUNTIME_ROOT: RUNTIME, LIVE_WORK: WORK, LIVE_CPUS: CPUS, LIVE_MEM: '4096', LIVE_SECS: '86400',
    LIVE_LOG: GUEST_LOG, LIVE_CACHE_IMG: CACHE, LIVE_CACHE_RW: '1', LIVE_RESTORE: SNAPSHOT,
    LIVE_TOUCH_PORT: String(BRIDGE_PORT), LIVE_TOUCH_HOST: '127.0.0.1', LIVE_TOUCH_DEBUG: '1',
    LIVE_KERNEL_WORKER: '1', LIVE_GUEST_WATCH: '1',
  }
  const proc = spawn('deno', ['run', '-A', 'scripts/run-live-node.mjs'], { cwd: REPO, env, stdio: ['ignore', out, out], detached: true })
  try { fs.writeFileSync(HOST_PID_FILE, String(proc.pid) + '\n') } catch {}
  state.hostPid = proc.pid
  log(`HOST spawned pid=${proc.pid}`)
  return proc
}

async function ensureViewer() {
  if (opts.noViewer) return
  try {
    const r = await fetchJson(VIEWER + '/version', 700)
    if (r.ok && r.json && r.json.viewerBuild) return
  } catch {}
  const out = fs.openSync('/tmp/opencode/demo-viewer.log', 'a')
  const vp = spawn(process.execPath, [
    path.join(REPO, 'scripts/fake-springboard-viewer.mjs'),
    '--ring', workPath('simfb.ring'), '--work', WORK, '--port', String(VIEWER_PORT), '--bridge', BRIDGE,
  ], { cwd: REPO, stdio: ['ignore', out, out], detached: true })
  try { fs.writeFileSync(VIEWER_PID_FILE, String(vp.pid) + '\n') } catch {}
  vp.unref()
  for (let i = 0; i < 25; i++) { await sleep(200); try { const r = await fetchJson(VIEWER + '/version', 500); if (r.ok) return } catch {} }
}

async function waitFor(fn, timeoutMs, intervalMs = 300) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) { const v = await fn(); if (v) return v; await sleep(intervalMs) }
  return null
}
function waitFileContains(p, needle, timeoutMs) {
  return waitFor(() => (readText(p).includes(needle) ? true : null), timeoutMs, 250)
}

let stopped = false
function cleanup(sig) {
  if (stopped) return
  stopped = true
  log('STOP ' + sig)
  killPidFile(HOST_PID_FILE)
  process.exit(0)
}
process.on('SIGINT', () => cleanup('SIGINT'))
process.on('SIGTERM', () => cleanup('SIGTERM'))

async function main() {
  log(`DEMO_RUNNER start app=${APP_SRC} work=${WORK}`)
  killPidFile(HOST_PID_FILE)
  const staged = stageApp()
  prepWork()
  await ensureViewer()
  setPhase('starting', 'restoring snapshot')
  const tRestore = Date.now()
  const hostProc = spawnHost(1)
  hostProc.on('exit', () => { if (!stopped) log('HOST_EXIT') })
  const ready = await waitFor(async () => {
    const h = await getHealth(800)
    return h && h.restored && h.daemon ? h : null
  }, 30000, 300)
  if (!ready) throw new Error('bridge/daemon not ready within 30s')
  state.metrics.restoreMs = Date.now() - tRestore
  log(`RESTORE_READY ms=${state.metrics.restoreMs}`)

  // Immediately neutralize the restored snapshot's 500ms home-pump timer (it
  // toggles probe alpha/marker and queues full-screen GPU commits every tick,
  // growing metalhostd by hundreds of MB before the probe is even loaded).
  // The probe injector later writes its dlopen trampoline at this same address;
  // the next timer tick loads the probe, and STOP_HOME_TICK is re-applied then.
  { const stopB64 = Buffer.from(STOP_HOME_TICK_PERL).toString('base64')
    const sr = await dex(`echo ${stopB64} | base64 -d > /tmp/stop_tick.pl; sudo -n perl /tmp/stop_tick.pl 2>&1`, 6, 12000)
    log('HOME_TICK_STOP_EARLY ' + (sr?.ok ? (sr.stdout || '').trim().replace(/\\s+/g, ' ').slice(0, 120) : JSON.stringify(sr).slice(0, 160)))
  }

  setPhase('starting', 'cleaning guest daemons')
  let r = await dex(CLEANUP_CMD, 15, 25000)
  log(`CLEANUP ok=${!!r?.ok} ms=${r?.ms} out=${(r?.stdout || '').trim().replace(/\\s+/g, ' ').slice(0, 260)}`)

  // Fast local emulation of kwemu's missing TBI / UDOT instruction paths:
  // patch libsystem_kernel on disk (for apps spawned later) and in existing
  // mldr processes through /proc/<pid>/mem (for SpringBoard/daemons already up).
  setPhase('launching', 'patching fast instruction paths')
  {
    // Run through a base64-decoded script file: the old inline `sudo -n sh -c '...'`
    // used '\'' inside a JS template literal, where \' collapses to ', so the awk
    // quoting broke and fixldapr2 never ran after restore. That left SpringBoard
    // and MTLCompilerService trapping on LDAPR (SIGILL -> 4 darlingserver RPCs per
    // trap) and darlingserver burning a core.
    const fastPatch = `#!/bin/sh
perl /work/patchfile.pl 2>&1 || true
sh /work/patchallmldr.sh 2>&1 || true
for p in $(ps -eo pid,comm | awk '$2=="fixldapr2" {print $1}'); do kill -9 $p 2>/dev/null; done
sleep 0.2
/work/fixldapr2 >/work/fixldapr2-run.log 2>&1 || true
tail -8 /work/fixldapr2-run.log 2>/dev/null || true
if command -v setsid >/dev/null 2>&1; then
  setsid /work/fixldapr2 --daemon --interval 200 --rescan 20000 >/work/fixldapr2.log 2>&1 </dev/null &
else
  nohup /work/fixldapr2 --daemon --interval 200 --rescan 20000 >/work/fixldapr2.log 2>&1 </dev/null &
fi
sleep 0.4
echo DAEMONS:
pgrep -af fixldapr2 | head -3
`
    const fastB64 = Buffer.from(fastPatch).toString('base64')
    r = await dex(`echo ${fastB64} | base64 -d > /tmp/fast_patch.sh; sudo -n sh /tmp/fast_patch.sh`, 12, 25000)
    const fastOut = (r?.stdout || '').trim().replace(/\s+/g, ' ')
    log(`FAST_PATCH ok=${!!r?.ok} ` + fastOut.slice(0, 900))
    if (!/DAEMONS:.*fixldapr2/.test(fastOut)) log('WARN fixldapr2 daemon not visible after FAST_PATCH')
  }

  // Bind-mount the demo executable over Preferences.app's executable in
  // launchd_sim's mount namespace (runtime mount stays read-only/unmodified).
  setPhase('launching', 'mounting ' + staged.bundleName)
  const ldPid = Number(ready.launchdPid || 0) || 1206
  const bindCmd = `sudo -n nsenter -t ${ldPid} -m -- sh -c 'mount --bind ${staged.guestExe} /runtime/Applications/Preferences.app/Preferences && mount --bind /work/dyld_sim.ldar /runtime/usr/lib/dyld_sim && echo BIND_OK'`
  let bound = false
  for (let i = 0; i < 3 && !bound; i++) {
    r = await dex(bindCmd, 6, 12000)
    bound = !!(r?.ok && /BIND_OK/.test(r.stdout || ''))
    if (!bound) { log(`BIND_RETRY ${JSON.stringify(r).slice(0, 200)}`); await sleep(400) }
  }
  if (!bound) throw new Error('bind mount failed: ' + JSON.stringify(r).slice(0, 220))
  log('DEMO_APP_BOUND ' + staged.guestExe)

  setPhase('launching', 'patching RunningBoard entitlement')
  const rbB64 = Buffer.from(RB_PATCH_PERL).toString('base64')
  let patched = false
  for (let i = 0; i < 3 && !patched; i++) {
    r = await dex(`echo ${rbB64} | base64 -d > /tmp/rb_patch.pl; sudo -n perl /tmp/rb_patch.pl`, 8, 15000)
    patched = !!(r?.ok && /new=20008052c0035fd6/.test(r.stdout || ''))
    if (!patched) await sleep(400)
  }
  if (!patched) throw new Error('RB patch failed: ' + JSON.stringify(r).slice(0, 200))

  setPhase('launching', 'loading probe')
  const tInject = Date.now()
  const injB64 = Buffer.from(buildInjectPerl('swprobe24.dylib')).toString('base64')
  r = await dex(`echo ${injB64} | base64 -d > /tmp/inj_sw.pl; sudo -n perl /tmp/inj_sw.pl 2>&1`, 25, 35000)
  if (!r?.ok || !/wrote=256/.test(r.stdout || '')) throw new Error('probe inject failed: ' + JSON.stringify(r).slice(0, 200))
  const probeOk = await waitFileContains(workPath('swprobe24.log'), 'P24 ready', 90000)
  if (!probeOk) throw new Error('probe did not reach P24 ready')
  log(`PROBE_READY ms=${Date.now() - tInject}`)
  // The swprobe injector overwrote home_commit_tick with a dlopen trampoline; once the probe is loaded, replace it with `ret` so the 500ms pump timer becomes a no-op instead of calling dlopen forever.
  { const stopB64 = Buffer.from(STOP_HOME_TICK_PERL).toString('base64')
    const sr = await dex(`echo ${stopB64} | base64 -d > /tmp/stop_tick.pl; sudo -n perl /tmp/stop_tick.pl 2>&1`, 6, 12000)
    if (!sr?.ok || !/wrote=4/.test(sr.stdout || '')) throw new Error('home tick stop failed: ' + JSON.stringify(sr).slice(0, 240))
    log('HOME_TICK_STOPPED ' + (sr.stdout || '').trim().replace(/\s+/g, ' '))
  }
  { const kbB64 = Buffer.from(PATCH_KB_PERL).toString('base64')
    const kr = await dex(`echo ${kbB64} | base64 -d > /tmp/kb_patch.pl; sudo -n perl /tmp/kb_patch.pl 2>&1`, 6, 12000)
    if (!kr?.ok || (kr.stdout || '').split('0x').length < 4 || !/wrote=4|already/.test(kr.stdout || '')) throw new Error('KeyboardArbiter/SceneWorkspace loop patch failed: ' + JSON.stringify(kr).slice(0, 240))
    log('KB_LOOP_PATCHED ' + (kr.stdout || '').trim().replace(/\s+/g, ' '))
  }
  await sleep(Math.max(5000, 12000 - (Date.now() - tInject)))

  setPhase('launching', 'opening ' + state.appName)
  await dex(CLEANUP_CMD, 12, 22000)
  rmFlag('app-booting')
  const tap = { down: await postTouch('down', SETTINGS_ICON.x, SETTINGS_ICON.y) }
  await sleep(150)
  tap.up = await postTouch('up', SETTINGS_ICON.x, SETTINGS_ICON.y)
  setFlag('app-booting')
  log('TAP ' + JSON.stringify(tap).slice(0, 180))
  await sleep(800)
  r = await dex(LOOPS_CMD, 8, 15000)
  log(`LOOPS ok=${!!r?.ok}`)

  const tLaunch = Date.now()
  let lastDetail = 0
  while (Date.now() - tLaunch < (opts.timeoutSec || 300) * 1000) {
    if (flag('app-ready') && flag('app-focus') && (fileStat('app-frame.png')?.size || 0) > 0) {
      state.metrics.launchMs = Date.now() - tLaunch
      // Quiesce crash-looping nonessential daemons so the app/CA gets CPU.
      const qr = await dex(`sudo -n sh /work/quiesce.sh`, 6, 12000)
      log(`QUIESCE ok=${!!qr?.ok}`)
      state.readyAt = Date.now()
      setPhase('ready', state.appName + ' ready')
      log(`DEMO_APP_READY launchMs=${state.metrics.launchMs} frameBytes=${fileStat('app-frame.png').size}`)
      break
    }
    if (Date.now() - lastDetail > 3000) {
      lastDetail = Date.now()
      const el = Math.round((Date.now() - tLaunch) / 1000)
      state.detail = `opening ${state.appName} (${el}s)`
      writeState()
      const h = await getHealth(1200)
      if (h && h.guestAlive === false) throw new Error('guest unresponsive during launch')
      const errTail = readText(workPath('apperr.log')).trim().split('\n').slice(-1)[0] || ''
      if (errTail) state.live = { appFrame: fileStat('app-frame.png') ? { size: fileStat('app-frame.png').size } : null, lastDetail: errTail.slice(0, 160) }
    }
    await sleep(400)
  }
  if (state.phase !== 'ready') throw new Error(`app did not become ready within ${opts.timeoutSec || 300}s`)
  writeState()
  if (opts.keepRunning) { await new Promise(() => {}) }
  // keep host alive until SIGINT even without --keep-running? runner should stay alive to serve viewer
  await new Promise(() => {})
}
main().catch((e) => {
  log('DEMO_RUNNER_FAIL ' + (e?.stack || e))
  setPhase('offline', String(e?.message ?? e))
  killPidFile(HOST_PID_FILE)
  process.exit(1)
})
