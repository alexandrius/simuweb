#!/usr/bin/env node
// Host controller for the live simulator: owns the restored VM process, runs
// the proven bring-up recipe with readiness polling (no blind sleeps except the
// probe settle window), watches guest/bridge/app health, auto-restarts on
// wedge/death, and publishes an honest state file consumed by the viewer.
//
// Usage: node scripts/live-controller.mjs [--work DIR] [--max-age-min N]
//                                        [--once] [--no-viewer] [--rebuild]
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
    if (a === '--once') out.once = true
    else if (a === '--no-viewer') out.noViewer = true
    else if (a === '--rebuild') out.rebuild = true
    else if (a === '--work') out.work = argv[++i]
    else if (a === '--max-age-min') out.maxAgeMin = Number(argv[++i])
    else if (a === '--probe-settle-ms') out.probeSettleMs = Number(argv[++i])
  }
  return out
}
const opts = parseArgs(process.argv.slice(2))
const WORK = opts.work || process.env.LIVE_WORK || '/tmp/opencode/simuweb-smp4'
const SNAPSHOT = process.env.LIVE_SNAPSHOT || '/tmp/opencode/warm-home-snapshot-smp4v15.snap'
const CACHE = process.env.LIVE_CACHE_IMG || '/tmp/opencode/cache-smp4v15.img'
const CPUS = process.env.LIVE_CPUS || '4'
const RUNTIME = process.env.SIMUWEB_RUNTIME_ROOT || '/tmp/opencode/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot'
const BRIDGE_PORT = Number(process.env.LIVE_TOUCH_PORT || 5191)
const VIEWER_PORT = Number(process.env.VIEWER_PORT || 5190)
const BRIDGE = `http://127.0.0.1:${BRIDGE_PORT}`
const VIEWER = `http://127.0.0.1:${VIEWER_PORT}`
const PROBE_SETTLE_MS = Number.isFinite(opts.probeSettleMs) ? opts.probeSettleMs : 40000
const MAX_AGE_MIN = Number.isFinite(opts.maxAgeMin) ? opts.maxAgeMin : Number(process.env.LIVE_MAX_AGE_MIN || 0)
const STATE_FILE = path.join(WORK, 'controller-state.json')
const HOST_PID_FILE = '/tmp/opencode/live-host.pid'
const VIEWER_PID_FILE = '/tmp/opencode/live-viewer.pid'
const CONTROLLER_PID_FILE = '/tmp/opencode/live-controller.pid'
const SETTINGS_ICON = { x: 0.846, y: 0.479 }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function log(...a) { console.log(new Date().toISOString(), ...a) }
function fileExists(p) { try { return fs.existsSync(p) } catch { return false } }
function workPath(name) { return path.join(WORK, name) }
function flag(name) { return fileExists(workPath(name)) }
function setFlag(name) { try { const fd = fs.openSync(workPath(name), 'w'); fs.closeSync(fd) } catch {} }
function rmFlag(name) { try { fs.rmSync(workPath(name), { force: true }) } catch {} }
function fileStat(name) { try { return fs.statSync(workPath(name)) } catch { return null } }

// ---------------- state publication ----------------
const state = {
  version: 2,
  phase: 'starting',
  detail: 'initializing controller',
  since: Date.now(),
  updatedAt: Date.now(),
  generation: 0,
  restarts: 0,
  hostPid: null,
  work: WORK,
  readyAt: 0,
  metrics: {},
  live: null,
  history: [],
  controllerPid: process.pid,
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
fs.mkdirSync(WORK, { recursive: true })
try { fs.writeFileSync(CONTROLLER_PID_FILE, String(process.pid) + '\n') } catch {}

// ---------------- process helpers ----------------
let hostProc = null
let hostExit = null
let viewerProc = null
function killPidFile(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim())
    if (pid > 1 && pid !== process.pid) {
      log(`KILL stale pid ${pid} from ${file}`)
      try { process.kill(-pid, 'SIGKILL') } catch {}
      try { process.kill(pid, 'SIGKILL') } catch {}
    }
  } catch {}
  try { fs.rmSync(file, { force: true }) } catch {}
}
function killHost() {
  if (hostProc) {
    const pid = hostProc.pid
    hostProc = null
    try { process.kill(-pid, 'SIGKILL') } catch {}
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
  killPidFile(HOST_PID_FILE)
}
async function waitHostDead(ms = 4000) {
  const t0 = Date.now()
  while (hostProc && Date.now() - t0 < ms) { await sleep(100) }
}

// ---------------- HTTP helpers ----------------
async function fetchJson(url, timeoutMs = 1500, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, ok: res.ok, json, text }
}
async function getHealth(timeoutMs = 2000) {
  try {
    const r = await fetchJson(BRIDGE + '/health', timeoutMs)
    return r.json
  } catch { return null }
}
async function dex(cmd, timeoutSec = 6, totalMs = (timeoutSec + 4) * 1000) {
  try {
    const r = await fetchJson(BRIDGE + '/debug/exec', totalMs, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd, timeoutSec }),
    })
    return r.json || { ok: false, error: `http ${r.status}: ${r.text.slice(0, 200)}` }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}
async function postTouch(phase, x, y) {
  const r = await fetchJson(BRIDGE + '/touch', 8000, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phase, x, y }),
  })
  return r.json
}
async function postButton(name, extra = {}) {
  const r = await fetchJson(BRIDGE + '/button', 8000, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, ...extra }),
  })
  return r.json
}

// ---------------- viewer management ----------------
let viewerEnsuring = false
async function ensureViewer() {
  if (opts.noViewer || viewerEnsuring) return
  viewerEnsuring = true
  try { return await ensureViewerInner() } finally { viewerEnsuring = false }
}
async function ensureViewerInner() {
  if (opts.noViewer) return
  try {
    const r = await fetchJson(VIEWER + '/version', 800)
    if (r.ok && r.json && r.json.viewerBuild) return
  } catch {}
  const out = fs.openSync('/tmp/opencode/live-viewer.log', 'a')
  viewerProc = spawn(process.execPath, [
    path.join(REPO, 'scripts/fake-springboard-viewer.mjs'),
    '--ring', workPath('simfb.ring'),
    '--work', WORK,
    '--port', String(VIEWER_PORT),
    '--bridge', BRIDGE,
  ], { cwd: REPO, stdio: ['ignore', out, out], detached: true })
  try { fs.writeFileSync(VIEWER_PID_FILE, String(viewerProc.pid) + '\n') } catch {}
  viewerProc.on('exit', (code, sig) => { log(`viewer exited code=${code} sig=${sig}`); viewerProc = null })
  for (let i = 0; i < 25; i++) {
    await sleep(200)
    try {
      const r = await fetchJson(VIEWER + '/version', 500)
      if (r.ok && r.json) { log('viewer started pid=' + viewerProc?.pid + ' build=' + r.json.viewerBuild); return }
    } catch {}
  }
  log('WARN viewer did not answer /version within 5s')
}

// ---------------- dylib deployment ----------------
function ensureDylibs(force) {
  const srcA = path.join(REPO, 'scripts/springboard-appshim.m')
  const srcP = path.join(REPO, 'scripts/springboard-swprobe.m')
  const dstA = workPath('appshim.dylib')
  const dstP = workPath('swprobe24.dylib')
  let need = force || !fileExists(dstA) || !fileExists(dstP)
  if (!need) {
    const sa = fs.statSync(srcA).mtimeMs
    const sp = fs.statSync(srcP).mtimeMs
    if (sa > fs.statSync(dstA).mtimeMs || sp > fs.statSync(dstP).mtimeMs) need = true
  }
  if (!need) return
  log('building/deploying dylibs into ' + WORK)
  const r = spawnSync(path.join(REPO, 'scripts/build-live-dylibs.sh'), ['--deploy', WORK], { cwd: REPO, stdio: 'inherit' })
  if (r.status !== 0) throw new Error('dylib build/deploy failed status=' + r.status)
}

// ---------------- guest script deployment + work prep ----------------
function deployGuestScripts() {
  const dir = path.join(REPO, 'scripts/live-guest')
  for (const name of ['oomguard.sh', 'memguard.sh', 'watchdog.sh', 'nicepref.sh', 'quiesce.sh', 'tbihook.bin', 'patchtbi.pl', 'patchfile.pl', 'patchudot.pl', 'patchallmldr.sh', 'fixudot_once', 'fixudot-watch.sh', 'fixldapr2', 'ldapr-sites.txt']) {
    const src = path.join(dir, name)
    const dst = workPath(name)
    try { fs.copyFileSync(src, dst); fs.chmodSync(dst, 0o755) } catch (e) { log('WARN copy guest script ' + name + ': ' + e.message) }
  }
}
function prepWork() {
  fs.mkdirSync(WORK, { recursive: true })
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
  for (const f of ['app-frame.png', 'app-frame.tmp.png', 'app-touch.log', 'app-focus', 'app-ready', 'app-focus.wake', 'app-self-rendered',
    'apperr.log', 'appout.log', 'app-heartbeat', 'app-capcfg', 'swprobe24.log', 'swprobe24.sig.log',
    'present_v14.log', 'memguard.log', 'watchdog.log', 'nicepref.log']) {
    try { fs.rmSync(workPath(f), { force: true }) } catch {}
  }
  for (const f of fs.readdirSync(WORK)) {
    if (/^springboard\.stderr\..*\.log$/.test(f)) { try { fs.truncateSync(workPath(f), 0) } catch {} }
    if (/^(do-home-|do-kill-icons)/.test(f)) { try { fs.rmSync(workPath(f), { force: true }) } catch {} }
  }
  // static Home Screen snapshot for the viewer's Home state (the restored
  // SpringBoard ring is black; this is a real capture from this simulator UI)
  try {
    const hp = path.join(REPO, 'artifacts/live-interactive-home-2026-12-18.png')
    if (fs.existsSync(hp)) fs.copyFileSync(hp, workPath('home-frame.png'))
  } catch {}
  deployGuestScripts()
}

// ---------------- bring-up helpers ----------------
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
    for (const sh of [16, 32, 48]) {
      const imm = Math.floor(val / 2 ** sh) & 0xffff
      if (imm) ins.push(movk(rd, imm, sh))
    }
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

const CLEANUP_CMD = `pids=$(ps -eo pid,args | awk '/\\/usr\\/libexec\\/(profiled|tccd)|ManagedSettingsAgent|SystemStatusServer.framework\\/Support\\/systemstatusd/ && !/awk/ {print $1}' | tr '\\n' ' '); ld=$(ps -eo pid,args | awk '/[l]aunchd_sim/ {print $1; exit}'); sb=$(ps -eo pid,args | awk '/[S]pringBoard.app.SpringBoard/ {print $1; exit}'); bd=$(ps -eo pid,args | awk '/[b]ackboardd$/ {print $1; exit}'); mh=$(ps -eo pid,args | awk '/[m]etalhostd$/ {print $1; exit}'); mt=$(ps -eo pid,args | awk '/[m]tlvk \\/dev/ {print $1; exit}'); echo "CLEAN_PIDS=$pids LD=$ld SB=$sb"; sudo -n sh -c "kill -9 $pids 2>/dev/null; sleep 1; sh /work/quiesce.sh; for p in $sb $bd $mh $mt $ld; do [ -e /proc/\\$p ] && echo -1000 > /proc/\\$p/oom_score_adj 2>/dev/null; done; pkill -CONT -f 'SpringBoard$' 2>/dev/null; sync; echo 3 > /proc/sys/vm/drop_caches"; sudo -n nsenter -t $ld -m -- rm -f /work/device-a64/data/tmp/simuweb-app-touch.log 2>/dev/null; free -m | head -2`
const LOOPS_CMD = `sudo -n sh -c 'setsid sh /work/oomguard.sh >/dev/null 2>&1 < /dev/null & setsid sh /work/memguard.sh >/dev/null 2>&1 < /dev/null & setsid sh /work/watchdog.sh >/dev/null 2>&1 < /dev/null & setsid sh /work/nicepref.sh >/dev/null 2>&1 < /dev/null & setsid sh /work/fixudot-watch.sh >/work/fixudotd.log 2>&1 < /dev/null &'; sleep 1; ps -eo pid,args | grep -E 'oomguard|memguard|watchdog|nicepref' | grep -v grep`

function spawnHost(gen) {
  killPidFile(HOST_PID_FILE)
  hostExit = null
  const logPath = `/tmp/opencode/live-host-${gen}.log`
  const out = fs.openSync(logPath, 'w')
  const env = {
    ...process.env,
    SIMUWEB_RUNTIME_ROOT: RUNTIME,
    LIVE_WORK: WORK,
    LIVE_CPUS: CPUS,
    LIVE_MEM: '4096',
    LIVE_SECS: '86400',
    LIVE_LOG: `/tmp/opencode/live-guest-${gen}.log`,
    LIVE_CACHE_IMG: CACHE,
    LIVE_CACHE_RW: '1',
    LIVE_RESTORE: SNAPSHOT,
    LIVE_TOUCH_PORT: String(BRIDGE_PORT),
    LIVE_TOUCH_HOST: '127.0.0.1',
    LIVE_TOUCH_DEBUG: '1',
    LIVE_KERNEL_WORKER: '1',
    LIVE_GUEST_WATCH: '1',
  }
  const proc = spawn('deno', ['run', '-A', 'scripts/run-live-node.mjs'], {
    cwd: REPO, env, stdio: ['ignore', out, out], detached: true,
  })
  hostProc = proc
  hostExit = null
  proc.on('exit', (code, sig) => { hostExit = { code, sig }; if (hostProc === proc) hostProc = null })
  try { fs.writeFileSync(HOST_PID_FILE, String(proc.pid) + '\n') } catch {}
  state.hostPid = proc.pid
  state.generation = gen
  log(`HOST spawned gen=${gen} pid=${proc.pid} log=${logPath}`)
  return proc
}

async function waitFor(fn, timeoutMs, intervalMs = 250) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn()
    if (v) return v
    await sleep(intervalMs)
  }
  return null
}
function readText(p) { try { return fs.readFileSync(p, 'utf8') } catch { return '' } }

function waitFileContains(p, needle, timeoutMs, fromOffset = 0) {
  return waitFor(() => {
    const txt = readText(p)
    if (txt.length > fromOffset && txt.indexOf(needle, fromOffset) >= 0) return true
    return null
  }, timeoutMs, 250)
}

function frameSig() {
  const st = fileStat('app-frame.png')
  return st ? `${st.size}:${Math.round(st.mtimeMs)}` : ''
}
async function injectTapNorm(nx, ny) {
  const down = await postTouch('down', nx, ny)
  await sleep(75)
  const up = await postTouch('up', nx, ny)
  return { down, up }
}
async function waitFrameChange(prevSig, timeoutMs, label, gen) {
  const t0 = Date.now()
  let lastDetail = 0, healthFails = 0
  while (Date.now() - t0 < timeoutMs) {
    if (hostExit) throw new Error('host exited during ' + label)
    const sig = frameSig()
    if (sig && sig !== prevSig) return { sig, ms: Date.now() - t0 }
    const now = Date.now()
    if (now - lastDetail > 1500) {
      lastDetail = now
      state.detail = label + ' (' + Math.round((now - t0) / 1000) + 's)'
      writeState()
      const h = await getHealth(1500)
      if (!h) { healthFails++; if (healthFails >= 2) throw new Error('bridge unreachable during ' + label) }
      else { healthFails = 0; if (h.guestAlive === false) throw new Error('guest unresponsive during ' + label) }
    }
    await sleep(200)
  }
  return null
}
// ---------------- bring-up ----------------
let tapLoopsStarted = false
async function tapSettingsAndMarkBooting() {
  rmFlag('app-booting')
  const down = await postTouch('down', SETTINGS_ICON.x, SETTINGS_ICON.y)
  await sleep(150)
  const up = await postTouch('up', SETTINGS_ICON.x, SETTINGS_ICON.y)
  setFlag('app-booting')
  return { down, up }
}

async function bringUp(gen, isRestart) {
  const m = {}
  state.metrics = m
  state.live = null
  state.readyAt = 0
  tapLoopsStarted = false
  const phaseStart = isRestart ? 'restarting' : 'starting'

  prepWork()
  ensureDylibs(false)
  setPhase(phaseStart, isRestart ? `restoring snapshot (attempt ${gen})` : 'restoring snapshot')
  const tRestore = Date.now()
  spawnHost(gen)

  // 1. bridge + daemon ready
  const ready = await waitFor(async () => {
    if (hostExit) throw new Error('host exited during restore: ' + JSON.stringify(hostExit))
    const h = await getHealth(800)
    return h && h.restored && h.daemon ? h : null
  }, 30000, 300).catch((e) => { throw e })
  if (!ready) throw new Error('bridge/daemon not ready within 30s')
  m.restoreMs = Date.now() - tRestore
  log(`RESTORE_READY gen=${gen} ms=${m.restoreMs} hostPid=${state.hostPid}`)

  // 2. cleanup heavy daemons + drop caches
  setPhase(phaseStart, 'cleaning guest daemons')
  let r = await dex(CLEANUP_CMD, 15, 25000)
  m.cleanupMs = r?.ms ?? null
  log(`CLEANUP ok=${!!r?.ok} ms=${r?.ms} exit=${r?.exitCode} out=${(r?.stdout || '').replace(/\s+/g, ' ').slice(0, 200)}`)

  // 2b. fast local emulation hooks + fresh LDAPR daemon + dyld_sim bind patch
  setPhase(phaseStart, 'patching fast instruction paths')
  {
    // Must be a base64-decoded script file: '\'' inside a JS template literal
    // collapses to ', breaking the inline sh -c quoting and silently skipping
    // fixldapr2 (leaving SpringBoard/MTLCompilerService trapping on LDAPR and
    // flooding darlingserver with sigprocess/interrupt RPCs).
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
  try {
    const br = await dex(`ld=$(ps -eo pid,args | awk '/[l]launchd_sim/ {print $1; exit}'); sudo -n nsenter -t $ld -m -- sh -c 'mount --bind /work/dyld_sim.ldar /runtime/usr/lib/dyld_sim && echo DYLD_BIND_OK'`, 6, 12000)
    log(`DYLD_SIM_BIND ok=${!!br?.ok && /DYLD_BIND_OK/.test(br?.stdout || '')}`)
  } catch (e) { log('DYLD_SIM_BIND_ERR ' + e.message) }

  // 3. patch RunningBoard entitlement
  setPhase(phaseStart, 'patching RunningBoard entitlement')
  m.patchMs = 0
  let patched = false, patchOut = ''
  const rbB64 = Buffer.from(RB_PATCH_PERL).toString('base64')
  for (let attempt = 0; attempt < 3 && !patched; attempt++) {
    const t0 = Date.now()
    r = await dex(`echo ${rbB64} | base64 -d > /tmp/rb_patch.pl; sudo -n perl /tmp/rb_patch.pl`, 8, 15000)
    m.patchMs += Date.now() - t0
    patchOut = (r?.stdout || '') + ' ' + (r?.stderr || '')
    if (r?.ok && /new=20008052c0035fd6/.test(r.stdout || '')) patched = true
    else { log(`PATCH_RETRY attempt=${attempt + 1} ok=${r?.ok} out=${patchOut.replace(/\s+/g, ' ').slice(0, 240)}`); await sleep(400) }
  }
  if (!patched) throw new Error('RunningBoard patch failed: ' + patchOut.replace(/\s+/g, ' ').slice(0, 240))
  log(`PATCHED ms=${m.patchMs}`)

  // 4. inject swprobe24 via pump trampoline
  setPhase(phaseStart, 'loading probe')
  const injB64 = Buffer.from(buildInjectPerl('swprobe24.dylib')).toString('base64')
  const tInject = Date.now()
  r = await dex(`echo ${injB64} | base64 -d > /tmp/inj_sw.pl; sudo -n perl /tmp/inj_sw.pl 2>&1`, 25, 35000)
  if (!r?.ok || !/wrote=256/.test(r.stdout || '')) throw new Error('probe inject failed: ' + JSON.stringify({ ok: r?.ok, err: r?.error, out: r?.stdout, se: r?.stderr }).slice(0, 300))
  const probeOk = await waitFileContains(workPath('swprobe24.log'), 'P24 ready', 90000, 0)
  if (!probeOk) throw new Error('probe did not reach P24 ready within 90s')
  m.probeReadyMs = Date.now() - tInject
  log(`PROBE_READY ms=${m.probeReadyMs}`)
  // Neutralize the 500ms pump timer trampoline once swprobe is loaded.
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
  // proven settle window after injection (recipe: wait ~40-45 s before touching Settings)
  const settleLeft = Math.max(5000, PROBE_SETTLE_MS - (Date.now() - tInject))
  if (settleLeft > 0) {
    setPhase(phaseStart, `probe loaded, settling (${Math.ceil(settleLeft / 1000)}s)`)
    await sleep(settleLeft)
  }
  if (hostExit) throw new Error('host exited during settle: ' + JSON.stringify(hostExit))

  // 5. pre-launch cleanup to free memory, then tap Settings icon
  setPhase('launching', 'opening Settings')
  await dex(CLEANUP_CMD, 12, 22000)
  const tLaunch = Date.now()
  m.launchAt = tLaunch
  let tap = await tapSettingsAndMarkBooting()
  log(`TAP_SETTINGS down=${JSON.stringify(tap.down)} up=${JSON.stringify(tap.up)}`)
  if (!tap.down?.ok || !tap.up?.ok) throw new Error('Settings tap failed: ' + JSON.stringify(tap).slice(0, 200))
  await sleep(800)

  // 6. start guest root loops (after probe is loaded)
  r = await dex(LOOPS_CMD, 8, 15000)
  tapLoopsStarted = !!(r?.ok && /oomguard/.test(r.stdout || ''))
  log(`LOOPS ok=${!!r?.ok} started=${tapLoopsStarted} out=${(r?.stdout || '').replace(/\s+/g, ' ').slice(0, 120)}`)

  // 7. wait for launch evidence (apperr.log from probe's APPLOG hook); retry tap once if none
  const apperrPath = workPath('apperr.log')
  let launched = await waitFor(() => {
    const st = fileStat('apperr.log')
    return st && st.size > 0 ? true : null
  }, 20000, 300)
  if (!launched) {
    log('TAP_RETRY no apperr.log within 20s, retapping Settings')
    tap = await tapSettingsAndMarkBooting()
    launched = await waitFor(() => {
      const st = fileStat('apperr.log')
      return st && st.size > 0 ? true : null
    }, 20000, 300)
  }
  if (!launched) throw new Error('Settings did not launch (no apperr.log after 2 taps)')
  log(`APP_LAUNCHING apperrSize=${fileStat('apperr.log')?.size}`)

  // 8. wait for honest app readiness (app-ready + app-focus + fresh frame)
  await waitForAppReady(gen, tLaunch)
  m.launchMs = Date.now() - tLaunch
  log(`APP_READY gen=${gen} launchMs=${m.launchMs} frameBytes=${fileStat('app-frame.png')?.size}`)
  // Quiesce crash-looping nonessential daemons once the app is ready so the
  // app/CoreAnimation get the 4 vCPUs.
  const qr = await dex('sudo -n sh /work/quiesce.sh', 6, 12000)
  log(`QUIESCE ok=${!!qr?.ok}`)
  state.readyAt = Date.now()
  setPhase('ready', 'Settings ready')
  return m
}

async function prefsProcessRunning() {
  // pgrep scans /proc in C and is fast even under 1-vCPU load (a shell loop
  // over /proc/*/cmdline timed out during launch and masked app crashes).
  // Bracket a character so the pattern cannot match the debug/exec shell's
  // own command line (pgrep -f would otherwise always find the shell).
  let pr = await dex(`pgrep -f '/Applications/[P]references.app/Preferences' | head -1`, 3, 6000)
  if (pr?.ok) return (pr.stdout || '').trim().length > 0
  pr = await dex(`pgrep -f 'UIKitApplication:com.apple.[P]references' | head -1`, 3, 6000)
  if (pr?.ok) return (pr.stdout || '').trim().length > 0
  pr = await dex(`ps -eo pid,args | grep -E '/Applications/[P]references\\.app/Preferences' | head -1`, 3, 8000)
  if (!pr?.ok) return null
  return (pr.stdout || '').trim().length > 0
}

async function waitForAppReady(gen, tLaunch) {
  let lastDetailAt = 0
  let missingProc = 0
  let missingSince = 0
  let lastProcCheck = 0
  const UI_TIMEOUT_MS = 9 * 60 * 1000
  while (true) {
    if (hostExit) throw new Error('host exited during launch: ' + JSON.stringify(hostExit))
    const now = Date.now()
    if (flag('app-ready') && flag('app-focus')) {
      const st = fileStat('app-frame.png')
      if (st && st.size > 0) return
    }
    if (now - tLaunch > UI_TIMEOUT_MS) throw new Error('Settings UI did not become ready within 9 min')
    if (now - lastDetailAt > 2000) {
      lastDetailAt = now
      const elapsed = Math.round((now - tLaunch) / 1000)
      state.detail = `starting Settings (${elapsed}s) — on v15 this takes ~2 minutes`
      writeState()
      const h = await getHealth(1200)
      if (!h) {
        const h2 = await getHealth(1500)
        if (!h2) throw new Error('bridge unreachable during launch')
      } else if (h.guestAlive === false) {
        throw new Error('guest unresponsive during launch: ' + (h.guestLastError || h.lastError || ''))
      }
    }
    if (now - tLaunch > 12000 && now - lastProcCheck > 6000) {
      lastProcCheck = now
      const running = await prefsProcessRunning()
      if (running === false) {
        missingProc++
        if (!missingSince) missingSince = now
        log(`LAUNCH_PROC_MISSING gen=${gen} count=${missingProc} forMs=${now - missingSince}`)
        // A foreground/background transition can briefly replace the process;
        // allow up to 35 s before concluding the launch really died.
        if (now - missingSince > 35000) throw new Error('Settings process exited before UI became ready')
      } else if (running === true) { missingProc = 0; missingSince = 0 }
    }
    await sleep(300)
  }
}

// ---------------- monitor ----------------
async function monitor(gen) {
  const readyAt = state.readyAt
  let healthFails = 0, guestDead = 0, daemonDead = 0, execFails = 0
  let lastProbeAt = 0, lastDetailAt = 0, lastLogAt = 0, lastViewerCheck = 0
  let bootingSince = 0
  let lastTouchCount = (await getHealth(1500))?.count ?? 0
  while (true) {
    await sleep(1500)
    if (hostExit) return `host exited ${JSON.stringify(hostExit)}`
    const now = Date.now()
    // app heartbeat: written from appshim's background poll thread every 500 ms
    // with poll=/main=/capturing=/capStart= fields. Main-thread stalls during a
    // legitimate capture are tolerated up to 45 s; a dead app/poll thread or a
    // non-capturing main-thread stall triggers recovery.
    if (flag('app-focus') && flag('app-ready')) {
      const hb = fileStat('app-heartbeat')
      const fileAge = hb ? Date.now() - hb.mtimeMs : Infinity
      if (fileAge > 5000) return `app heartbeat stopped (${Number.isFinite(fileAge) ? Math.round(fileAge / 1000) + 's' : 'missing'})`
      const txt = readText(workPath('app-heartbeat'))
      const kv = {}
      for (const tok of txt.trim().split(/\s+/)) { const i = tok.indexOf('='); if (i > 0) kv[tok.slice(0, i)] = Number(tok.slice(i + 1)) }
      const mainAge = Number.isFinite(kv.poll) && Number.isFinite(kv.main) ? kv.poll - kv.main : 0
      const capAge = kv.capturing && Number.isFinite(kv.capStart) ? kv.poll - kv.capStart : 0
      if (kv.capturing && capAge > 60000) return `frame capture stuck (${Math.round(capAge / 1000)}s)`
      if (mainAge > 120000 && !(kv.capturing && capAge < 60000)) return `app main thread stalled (${Math.round(mainAge / 1000)}s)`
      if (kv.capturing && capAge > 4000 && now - lastLogAt > 30000) log(`CAPTURE_BUSY gen=${gen} capAge=${Math.round(capAge / 500) / 2}s mainAge=${Math.round(mainAge / 1000)}s`)
    }
    // Home screen -> tap Settings: appshim clears app-booting when the app is
    // frontmost+ready. If it stays set without focus, treat it as a relaunch
    // (quick resume or slow cold launch) and keep the viewer honest.
    if (flag('app-booting') && !flag('app-focus')) {
      if (!bootingSince) {
        bootingSince = Date.now()
        setPhase('launching', 'opening Settings')
      }
      if (Date.now() - bootingSince > 6000) {
        // Home -> tap Settings icon: SpringBoard's background->foreground scene
        // resume on this restored stack stalls for 60s+ and often drops the app.
        // Recover deterministically with a fresh restore (about 2 minutes) and
        // clear status instead of hanging on "Opening Settings…".
        return 'reopen Settings after Home — restarting cleanly'
      }
    } else {
      bootingSince = 0
    }
    const h = await getHealth(2000)
    if (!h) {
      healthFails++
      if (healthFails >= 3) return 'touch bridge unreachable for 3 checks'
    } else {
      healthFails = 0
      if (h.guestAlive === false) {
        guestDead++
        if (guestDead >= 2) return `guest unresponsive (${h.guestLastError || h.lastError || 'probe failed'})`
      } else guestDead = 0
      if (!h.daemon && !h.daemonStarting) {
        daemonDead++
        if (daemonDead >= 3 && /kwtty|start failed|timeout|unavailable/i.test(h.lastError || '')) {
          return `touch daemon dead (${h.lastError || h.lastDetail || 'no daemon'})`
        }
      } else daemonDead = 0
      if (typeof h.count === 'number' && h.count !== lastTouchCount) { lastTouchCount = h.count; }
      state.live = {
        appFocus: flag('app-focus'), appReady: flag('app-ready'), appBooting: flag('app-booting'),
        appFrame: (() => { const st = fileStat('app-frame.png'); return st ? { size: st.size, ageMs: Date.now() - st.mtimeMs } : null })(),
        appHeartbeat: (() => { const st = fileStat('app-heartbeat'); return st ? { ageMs: Date.now() - st.mtimeMs } : null })(),
        guestAlive: h.guestAlive, guestProbeMs: h.guestProbeMs, touchCount: h.count,
        daemon: !!h.daemon, lastDetail: h.lastDetail || '',
      }
    }
    // keep the viewer process alive (page auto-reloads when the build changes)
    if (!opts.noViewer && now - lastViewerCheck > 10000) {
      lastViewerCheck = now
      try {
        const vr = await fetchJson(VIEWER + '/version', 700)
        if (!vr.ok) throw new Error('bad status')
      } catch {
        log('VIEWER_DOWN respawning viewer')
        await ensureViewer()
      }
    }
    // controller-side guest exec backup probe every ~6s
    if (now - lastProbeAt > 6000) {
      lastProbeAt = now
      const r = await dex('cat /proc/uptime', 2, 5000)
      if (!r?.ok) {
        execFails++
        if (execFails >= 2) return `guest exec probe failed (${r?.error || 'timeout'})`
      } else execFails = 0
    }
    // proactive recycle (optional)
    if (MAX_AGE_MIN > 0 && Date.now() - readyAt > MAX_AGE_MIN * 60000) return `proactive recycle after ${MAX_AGE_MIN}m`
    if (now - lastDetailAt > 2000) { lastDetailAt = now; writeState() }
    if (now - lastLogAt > 60000) {
      lastLogAt = now
      const hb = fileStat('app-heartbeat')
      log(`ALIVE gen=${gen} uptime=${Math.round((now - readyAt) / 1000)}s focus=${flag('app-focus')} ready=${flag('app-ready')} touchCount=${state.live?.touchCount} hbAge=${hb ? Math.round((now - hb.mtimeMs) / 100) / 10 : 'n/a'}s persistent=${state.live?.touchCount ? 'y' : 'n'}`)
    }
  }
}

// ---------------- main loop ----------------
let stopping = false
async function shutdown(sig) {
  if (stopping) return
  stopping = true
  log('SHUTDOWN signal=' + sig)
  setPhase('offline', 'controller stopped')
  killHost()
  if (viewerProc) { try { process.kill(-viewerProc.pid, 'SIGKILL') } catch {} }
  else killPidFile(VIEWER_PID_FILE)
  await sleep(300)
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))

async function main() {
  log(`CONTROLLER start pid=${process.pid} work=${WORK} bridge=${BRIDGE} viewer=${VIEWER} settleMs=${PROBE_SETTLE_MS} maxAgeMin=${MAX_AGE_MIN}`)
  ensureDylibs(!!opts.rebuild)
  await ensureViewer()
  // Keep the viewer process alive in every phase (bring-up, warmup, monitor)
  // so page auto-reload and controller-state overlays always work.
  setInterval(() => { void ensureViewer() }, 5000)
  killPidFile(HOST_PID_FILE)
  let gen = 0
  let consecutiveFails = 0
  let lastGenOk = false
  while (!stopping) {
    gen++
    state.restarts = Math.max(0, gen - 1)
    const startedAt = Date.now()
    let reason = ''
    try {
      await bringUp(gen, gen > 1)
      consecutiveFails = 0
      lastGenOk = true
      if (opts.once) {
        log('ONCE mode: bring-up complete; monitoring without auto-restart on failure')
        reason = await monitor(gen)
        log('ONCE monitor ended: ' + reason)
        setPhase('offline', reason)
        return
      }
      reason = await monitor(gen)
      log(`UNHEALTHY gen=${gen} reason=${reason}`)
    } catch (e) {
      reason = 'bring-up: ' + (e?.message ?? e)
      lastGenOk = false
      consecutiveFails++
      log(`BRINGUP_FAILED gen=${gen} ${reason}`)
    }
    state.history.push({ generation: gen, startedAt, endedAt: Date.now(), readyAt: state.readyAt || null, reason })
    if (state.history.length > 30) state.history.shift()
    setPhase('restarting', reason + ' — restarting')
    await killHost()
    await sleep(1200)
    if (consecutiveFails >= 4) {
      setPhase('offline', `recovery paused after ${consecutiveFails} failed attempts: ${reason}`)
      log('RECOVERY_PAUSED 15s')
      await sleep(15000)
      consecutiveFails = 0
    }
  }
}
main().catch((e) => {
  log('FATAL ' + (e?.stack || e))
  try { setPhase('offline', 'controller fatal: ' + String(e?.message ?? e)) } catch {}
  killHost()
  process.exit(1)
})
