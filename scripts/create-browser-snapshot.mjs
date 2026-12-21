#!/usr/bin/env node
// Creates a browser-native warm snapshot with the real Settings app launched
// and foreground-ready (v16), using the same guest bring-up recipe as
// public/live.html but running the VM under Deno (scripts/run-live-node.mjs)
// so the snapshot can be written to disk directly.
//
//   node scripts/create-browser-snapshot.mjs
//
// Inputs (defaults):
//   snapshot  /tmp/opencode/warm-home-snapshot-smp4v15.snap
//   cache     /tmp/opencode/cache-smp4v15.img (+ .kwsnap)
//   work      /tmp/opencode/simuweb-smp4
// Outputs:
//   /tmp/opencode/warm-settings-snapshot-smp4v16.snap
//   /tmp/opencode/cache-smp4v16.img (+ .kwsnap)
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildInjectPerl, RB_PATCH_PERL, STOP_HOME_TICK_PERL, PATCH_KB_PERL } from '../public/live-guest.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORK = process.env.LIVE_WORK || '/tmp/opencode/simuweb-smp4'
const BASE_SNAP = process.env.LIVE_SNAPSHOT || '/tmp/opencode/warm-home-snapshot-smp4v15.snap'
const BASE_CACHE = process.env.LIVE_CACHE_IMG || '/tmp/opencode/cache-smp4v15.img'
const OUT_SNAP = process.env.OUT_SNAPSHOT || '/tmp/opencode/warm-settings-snapshot-smp4v16.snap'
const OUT_CACHE = process.env.OUT_CACHE || '/tmp/opencode/cache-smp4v16.img'
const RUNTIME = process.env.SIMUWEB_RUNTIME_ROOT || '/tmp/opencode/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot'
const PORT = Number(process.env.LIVE_TOUCH_PORT || 5194)
const BRIDGE = `http://127.0.0.1:${PORT}`
const SETTLE_MS = Number(process.env.SETTLE_MS || 10000)
const PRE_TAP_SETTLE_MS = Number(process.env.PRE_TAP_SETTLE_MS || 34000)
const WAIT_READY_MS = Number(process.env.WAIT_READY_MS || 300000)
const LOG = process.env.CREATE_LOG || '/tmp/opencode/create-browser-snapshot.log'
const HOST_LOG = '/tmp/opencode/create-v16-host.log'
const TRIGGER = path.join(WORK, 'snapshot-trigger')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const logFile = fs.createWriteStream(LOG, { flags: 'w' })
function log(...a) {
  const line = new Date().toISOString() + ' ' + a.join(' ')
  console.log(line)
  logFile.write(line + '\n')
}
const b64 = (s) => Buffer.from(s).toString('base64')

async function fetchJson(url, timeoutMs, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, ok: res.ok, json, text }
}
async function getHealth(timeoutMs = 1500) {
  try { return (await fetchJson(BRIDGE + '/health', timeoutMs)).json } catch { return null }
}
async function dex(cmd, timeoutSec = 15, totalMs) {
  const t0 = Date.now()
  try {
    const r = await fetchJson(BRIDGE + '/debug/exec', totalMs || (timeoutSec + 10) * 1000, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd, timeoutSec }),
    })
    return r.json || { ok: false, error: `http ${r.status}: ${r.text.slice(0, 200)}`, ms: Date.now() - t0 }
  } catch (e) { return { ok: false, error: String(e?.message ?? e), ms: Date.now() - t0 } }
}
async function postTouch(phase, x, y) {
  try {
    const r = await fetchJson(BRIDGE + '/touch', 8000, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phase, x, y }),
    })
    return r.json
  } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
}
function waitFor(fn, timeoutMs, intervalMs = 250) {
  return (async () => {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      const v = await fn()
      if (v) return v
      await sleep(intervalMs)
    }
    return null
  })()
}
function rmWork(name) { try { fs.rmSync(path.join(WORK, name), { force: true }) } catch {} }
function readText(p) { try { return fs.readFileSync(p, 'utf8') } catch { return '' } }
function workFile(name) { return path.join(WORK, name) }

// ---- 1. prepare a fresh v16 cache copy + clean work flags ----
for (const f of [OUT_CACHE, OUT_CACHE + '.kwsnap']) { try { fs.rmSync(f, { force: true }) } catch {} }
log('cloning cache image', BASE_CACHE, '->', OUT_CACHE)
{
  const r = spawnSync('cp', ['-c', BASE_CACHE, OUT_CACHE], { stdio: 'inherit' })
  if (r.status !== 0) spawnSync('cp', [BASE_CACHE, OUT_CACHE], { stdio: 'inherit' })
  if (fs.existsSync(BASE_CACHE + '.kwsnap')) fs.copyFileSync(BASE_CACHE + '.kwsnap', OUT_CACHE + '.kwsnap')
}
for (const f of ['app-booting', 'app-ready', 'app-focus', 'app-heartbeat', 'app-frame.png', 'app-frame.tmp.png', 'apperr.log', 'appout.log',
  'swprobe24.log', 'swprobe24.sig.log', 'app-touch.log', 'app-capcfg', 'snapshot-trigger', 'fixldapr2.log', 'fixldapr2-run.log', 'patchudot.out', 'patchtbi.out']) rmWork(f)
try {
  for (const f of fs.readdirSync(WORK)) {
    if (/^springboard\.stderr\..*\.log$/.test(f)) { try { fs.truncateSync(workFile(f), 0) } catch {} }
    if (/^(do-home-|do-kill-icons)/.test(f)) rmWork(f)
  }
} catch {}
for (const name of ['appshim-live.dylib', 'swprobe24-live.dylib', 'dyld_sim.ldar']) {
  if (!fs.existsSync(workFile(name))) {
    console.error(`missing ${workFile(name)}; run scripts/build-browser-dylibs.sh ${WORK} (and controller prepWork for dyld_sim.ldar)`)
    process.exit(2)
  }
}
// deploy guest scripts from repo (like controller prepWork)
for (const name of ['oomguard.sh', 'memguard.sh', 'watchdog.sh', 'nicepref.sh', 'quiesce.sh', 'tbihook.bin', 'patchtbi.pl', 'patchfile.pl',
  'patchudot.pl', 'patchallmldr.sh', 'fixudot_once', 'fixudot-watch.sh', 'fixldapr2', 'ldapr-sites.txt']) {
  const src = path.join(REPO, 'scripts/live-guest', name)
  try { fs.copyFileSync(src, workFile(name)); fs.chmodSync(workFile(name), 0o755) } catch {}
}
if (!fs.existsSync(workFile('dyld_sim.ldar'))) {
  try {
    const sim = Buffer.from(fs.readFileSync(path.join(RUNTIME, 'usr/lib/dyld_sim')))
    for (const [off, oldw, neww] of [[0x190b8, 0xf8bfc109, 0xc8dffd09], [0x190c4, 0xf8bfc129, 0xc8dffd29], [0x1911c, 0xf8bfc108, 0xc8dffd08]]) {
      const cur = sim.readUInt32LE(off)
      if (cur === oldw) sim.writeUInt32LE(neww, off)
      else if (cur !== neww) throw new Error('unexpected word at dyld_sim+' + off.toString(16))
    }
    fs.writeFileSync(workFile('dyld_sim.ldar'), sim)
  } catch (e) { log('dyld_sim.ldar create failed:', e.message) }
}

// ---- 2. spawn the Deno restore VM with snapshot-save wait ----
const out = fs.openSync(HOST_LOG, 'w')
const env = {
  ...process.env,
  SIMUWEB_RUNTIME_ROOT: RUNTIME,
  LIVE_WORK: WORK,
  LIVE_CPUS: '4',
  LIVE_MEM: '4096',
  LIVE_CACHE_IMG: OUT_CACHE,
  LIVE_CACHE_RW: '1',
  LIVE_RESTORE: BASE_SNAP,
  LIVE_TOUCH_PORT: String(PORT),
  LIVE_TOUCH_DEBUG: '1',
  LIVE_KERNEL_WORKER: '1',
  LIVE_GUEST_WATCH: '0',
  LIVE_SNAPSHOT_SAVE: OUT_SNAP,
  LIVE_SNAPSHOT_TRIGGER: TRIGGER,
  LIVE_LOG: '/tmp/opencode/create-v16-guest.log',
}
const host = spawn('deno', ['run', '-A', 'scripts/run-live-node.mjs'], { cwd: REPO, env, stdio: ['ignore', out, out], detached: true })
let hostExit = null
host.on('exit', (code, sig) => { hostExit = { code, sig } })
log('host spawned pid=' + host.pid)
try {
  const tRestore = Date.now()
  const ready = await waitFor(async () => {
    if (hostExit) throw new Error('host exited during restore: ' + JSON.stringify(hostExit))
    const h = await getHealth(1000)
    return h && h.restored && h.daemon ? h : null
  }, 40000, 300)
  if (!ready) throw new Error('bridge/daemon not ready within 40s')
  log(`RESTORE_READY ms=${Date.now() - tRestore} launchdPid=${ready.daemon.launchdPid} guestPid=${ready.daemon.guestPid}`)

  // ---- 3. guest setup ----
  const ids = await dex(`for q in $(pgrep -x mldr); do c=$(sudo -n cat /proc/$q/cmdline 2>/dev/null | tr "\\0" " "); case "$c" in */backboardd*) echo BB=$q;; /Volumes/SystemRoot/runtime/sbin/launchd_sim*) echo LD=$q;; esac; done`, 8)
  const ldPid = Number((/LD=(\d+)/.exec(ids.stdout || '') || [])[1] || ready.daemon.launchdPid)
  const bbPid = Number((/BB=(\d+)/.exec(ids.stdout || '') || [])[1] || 0)
  log(`PIDS ld=${ldPid} bb=${bbPid}`)

  const mkCleanup = (drop) => `pids=$(ps -eo pid,args | awk '/\\/usr\\/libexec\\/(profiled|tccd)|ManagedSettingsAgent|SystemStatusServer.framework\\/Support\\/systemstatusd/ && !/awk/ {print $1}' | tr '\\n' ' '); sb=$(ps -eo pid,args | awk '/[S]pringBoard.app.SpringBoard/ {print $1; exit}'); bd=$(ps -eo pid,args | awk '/[b]ackboardd$/ {print $1; exit}'); mh=$(ps -eo pid,args | awk '/[m]etalhostd$/ {print $1; exit}'); mt=$(ps -eo pid,args | awk '/[m]tlvk \\/dev/ {print $1; exit}'); loops=$(ps -eo pid,args | awk '/[m]emguard\\.sh|[o]omguard\\.sh|[n]icepref\\.sh|[f]ixudot-watch\\.sh|[w]atchdog\\.sh/ {print $1}' | tr '\\n' ' '); echo "CLEAN_PIDS=$pids SB=$sb LOOPS=$loops"; sudo -n sh -c "kill -9 $pids $loops 2>/dev/null; sleep 1; sh /work/quiesce.sh; for p in $sb $bd $mh $mt; do [ -e /proc/\\$p ] && echo -1000 > /proc/\\$p/oom_score_adj 2>/dev/null; done; pkill -CONT -f 'SpringBoard$' 2>/dev/null; sync${drop}"; sudo -n nsenter -t ${ldPid} -m -- rm -f /work/device-a64/data/tmp/simuweb-app-touch.log 2>/dev/null; free -m | head -2`
  // Never drop clean page cache after probe/app dylibs are loaded: their
  // 9p file-backed pages would be evicted and cannot be re-faulted after the
  // snapshot is restored (stale 9p fids -> SIGBUS on dlopen/page-in).
  const cleanupCmd = mkCleanup('; echo 3 > /proc/sys/vm/drop_caches')
  const cleanupNoDrop = mkCleanup('')
  let r = await dex(cleanupCmd, 20, 30000)
  log(`CLEANUP ok=${!!r.ok} ms=${r.ms} ${(r.stdout || '').replace(/\s+/g, ' ').slice(0, 160)}`)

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
  r = await dex(`echo ${b64(fastPatch)} | base64 -d > /tmp/fast_patch.sh; sudo -n sh /tmp/fast_patch.sh`, 20, 30000)
  log(`FAST_PATCH ok=${!!r.ok} ${(r.stdout || '').replace(/\s+/g, ' ').slice(0, 500)}`)

  r = await dex(`sudo -n nsenter -t ${ldPid} -m -- sh -c 'mount --bind /work/dyld_sim.ldar /runtime/usr/lib/dyld_sim && echo DYLD_BIND_OK'`, 8, 15000)
  log(`DYLD_BIND ok=${/DYLD_BIND_OK/.test(r.stdout || '')}`)

  let patched = false
  for (let attempt = 0; attempt < 3 && !patched; attempt++) {
    r = await dex(`echo ${b64(RB_PATCH_PERL)} | base64 -d > /tmp/rb_patch.pl; sudo -n perl /tmp/rb_patch.pl`, 10, 20000)
    if (r.ok && /new=20008052c0035fd6/.test(r.stdout || '')) patched = true
    else await sleep(400)
  }
  log(`RB_PATCH ok=${patched} ${(r.stdout || '').replace(/\s+/g, ' ').slice(0, 160)}`)

  const tInject = Date.now()
  r = await dex(`echo ${b64(buildInjectPerl('swprobe24-live.dylib'))} | base64 -d > /tmp/inj_sw.pl; sudo -n perl /tmp/inj_sw.pl 2>&1`, 25, 40000)
  log(`INJECT ok=${!!r.ok && /wrote=256/.test(r.stdout || '')} ms=${Date.now() - tInject} out=${(r.stdout || '').replace(/\s+/g, ' ').slice(0, 120)}`)
  const probeOk = await waitFor(() => readText(workFile('swprobe24.log')).includes('P24 ready'), 90000, 250)
  log(`PROBE_READY ok=${!!probeOk} ms=${Date.now() - tInject}`)
  if (!probeOk) throw new Error('swprobe did not reach P24 ready')

  r = await dex(`echo ${b64(STOP_HOME_TICK_PERL)} | base64 -d > /tmp/stop_tick.pl; sudo -n perl /tmp/stop_tick.pl 2>&1`, 8, 15000)
  log(`HOME_TICK_STOP ok=${/wrote=4/.test(r.stdout || '')} ${(r.stdout || '').trim()}`)
  r = await dex(`echo ${b64(PATCH_KB_PERL)} | base64 -d > /tmp/kb_patch.pl; sudo -n perl /tmp/kb_patch.pl 2>&1`, 8, 15000)
  log(`KB_PATCH ok=${/wrote=4|already/.test(r.stdout || '')} ${(r.stdout || '').replace(/\s+/g, ' ').slice(0, 160)}`)

  const fbSeq = () => {
    try {
      const b = fs.readFileSync(workFile('framebuffer.bgra'))
      return b.length >= 16 ? b.readUInt32LE(12) : 0
    } catch { return 0 }
  }
  // Controller recipe: wait out the probe injection settle window and run a
  // pre-launch cleanup before tapping Settings; tapping earlier leaves
  // SpringBoard's app-open transition unbalanced (SBSwitcher stuck, app never
  // shown on the display).
  log(`PRE_TAP_SETTLE ${PRE_TAP_SETTLE_MS} ms`)
  await sleep(PRE_TAP_SETTLE_MS)
  await dex(cleanupNoDrop, 15, 25000)
  await sleep(1500)

  // ---- 4. tap Settings via bridge simhid daemon and wait app-ready/app-focus ----
  rmWork('app-booting'); rmWork('app-ready'); rmWork('app-focus')
  const seq0 = fbSeq()
  const tTap = Date.now()
  const down = await postTouch('down', 0.846, 0.479)
  await sleep(150)
  const up = await postTouch('up', 0.846, 0.479)
  log(`TAP_SETTINGS down=${JSON.stringify(down)} up=${JSON.stringify(up)}`)
  if (!down?.ok || !up?.ok) throw new Error('Settings tap failed')
  const readyApp = await waitFor(async () => {
    if (hostExit) throw new Error('host exited during launch')
    const ar = fs.existsSync(workFile('app-ready'))
    const af = fs.existsSync(workFile('app-focus'))
    if (ar && af) return true
    return null
  }, WAIT_READY_MS, 500)
  if (!readyApp) {
    const ps = await dex(`ps -eo pid,stat,pcpu,comm,args | grep -E 'Preferences|SpringBoard' | grep -v grep | cut -c1-140`, 8)
    throw new Error(`Settings not ready in ${WAIT_READY_MS}ms; ps=${(ps.stdout || '').replace(/\s+/g, ' ')}`)
  }
  const launchMs = Date.now() - tTap
  log(`APP_READY launchMs=${launchMs} fbSeq0=${seq0} fbSeqNow=${fbSeq()}`)
  const pre = await dex(`ps -eo pid,stat,pcpu,comm,args | grep -E 'Preferences.app/Preferences' | grep -v grep | cut -c1-140`, 8)
  log(`APP_PROC ${(pre.stdout || '').trim()}`)
  const newFrame = await waitFor(() => { const s = fbSeq(); return s > seq0 ? s : null }, 90000, 1000)
  log(`DISPLAY_FRAME seq=${newFrame || fbSeq()} (was ${seq0}) ok=${!!newFrame}`)
  const sbBad = readText(workFile('springboard.stderr.325.log')).includes('Unbalanced calls to begin/end appearance transitions')
  if (sbBad) log('WARN SpringBoard stderr has Unbalanced appearance transitions')

  // settle: let the app finish its initial layout/present, quiesce again, quiet 9p
  log(`SETTLE ${SETTLE_MS} ms`)
  await sleep(SETTLE_MS)
  // Wait for the app's main thread to be responsive (heartbeat main tick fresh):
  // a blocked main thread means an initial CA/SwiftUI commit is still running.
  for (let i = 0; i < 90; i++) {
    const hb = readText(workFile('app-heartbeat'))
    const mm = /main=(\d+)/.exec(hb)
    const fresh = mm && Date.now() - Number(mm[1]) < 2500
    if (fresh) { await sleep(1500); const hb2 = readText(workFile('app-heartbeat')); const m2 = /main=(\d+)/.exec(hb2); if (m2 && Date.now() - Number(m2[1]) < 2500) break }
    await sleep(500)
  }
  await dex(cleanupNoDrop, 15, 25000)
  // A SIGSTOPped task cannot park for a machine snapshot (errno 16 "did not
  // park"): resume stopped tasks right before saving; the browser's guest
  // setup quiesces crash-loopers again after restore.
  const cont = await dex(`sudo -n sh -c 'for d in /proc/[0-9]*; do s=$(grep "^State:" $d/status 2>/dev/null); case "$s" in *T*) kill -CONT \${d#/proc/} 2>/dev/null;; esac; done; echo CONT_OK'`, 10, 15000)
  log(`CONT_STOPPED ok=${/CONT_OK/.test(cont.stdout || '')} ${(cont.stdout || '').replace(/\s+/g, ' ').slice(0, 120)}`)
  await sleep(1200)

  // ---- 5. trigger snapshot save and wait for the file ----
  rmWork('snapshot-trigger')
  try { fs.rmSync(OUT_SNAP, { force: true }) } catch {}
  try { fs.rmSync(OUT_SNAP + '.tmp', { force: true }) } catch {}
  const trigAt = Date.now()
  log('TRIGGER_SNAPSHOT ' + OUT_SNAP)
  fs.writeFileSync(TRIGGER, '')
  const snapOk = await waitFor(() => {
    if (fs.existsSync(OUT_SNAP) && !fs.existsSync(OUT_SNAP + '.tmp')) {
      const st = fs.statSync(OUT_SNAP)
      if (st.size > 100 * 1024 * 1024 && st.mtimeMs >= trigAt - 2000) return st
    }
    if (hostExit) throw new Error('host exited before snapshot written: ' + JSON.stringify(hostExit))
    return null
  }, 600000, 500)
  if (!snapOk) throw new Error('snapshot not written within 600s')
  log(`SNAPSHOT_WRITTEN path=${OUT_SNAP} bytes=${snapOk.size}`)
  // parse header summary
  try {
    const fd = fs.openSync(OUT_SNAP, 'r')
    const head = Buffer.alloc(1024 * 1024)
    fs.readSync(fd, head, 0, head.length, 0)
    fs.closeSync(fd)
    const hlen = head.readUInt32LE(8)
    const h = JSON.parse(head.subarray(12, 12 + hlen).toString())
    log(`SNAPSHOT_HEADER cpus=${h.cpus} memoryBytes=${h.memoryBytes} chunks=${h.chunks} disks=${JSON.stringify(h.disks?.map((d) => ({ name: d.name, gen: d.gen, identity: d.identity })))}`)
  } catch (e) { log('header parse failed: ' + e.message) }
  log('CREATE_BROWSER_SNAPSHOT_DONE')
} catch (e) {
  log('CREATE_BROWSER_SNAPSHOT_FAIL ' + (e?.stack || e))
  process.exitCode = 1
} finally {
  try { if (!hostExit) process.kill(-host.pid, 'SIGKILL') } catch {}
  try { if (!hostExit) process.kill(host.pid, 'SIGKILL') } catch {}
  logFile.end()
}
