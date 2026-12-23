#!/usr/bin/env node
// Builds the browser-native warm snapshot (default: v22-base -> v22) from an
// existing lean-host snapshot. The Xcode sample apps are preloaded through the
// lean host's control socket, backgrounded, and saved so clicking an icon on
// the fake home screen resumes an already-running app instead of cold-starting
// it in the browser.
//
//   1. scripts/build-demo-apps.sh            (xcodebuild + slot Info.plists)
//   2. node scripts/create-lean-snapshot.mjs
//
// Env overrides:
//   LIVE_SNAPSHOT / LIVE_CACHE_IMG  base snapshot + cache (v22-base)
//   OUT_SNAPSHOT / OUT_CACHE        output snapshot + cache (v22)
//   LIVE_DEMO_SRC                   built sample apps (artifacts/demo-apps)
//   PRELOAD_APPS                    comma-separated bundle ids
//   PRELOAD_HOME=1                  go home after preloading (default 1)
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORK = process.env.LIVE_WORK || path.join(REPO, '.simuweb-x86/work')
const BASE_SNAP = process.env.LIVE_SNAPSHOT || path.join(REPO, '.simuweb-x86/snapshots/warm-lean-snapshot-27.3-base.snap')
const BASE_CACHE = process.env.LIVE_CACHE_IMG || path.join(REPO, '.simuweb-x86/snapshots/cache-27.3-base.img')
const M2W = process.env.LIVE_M2W === '1' || (process.env.LIVE_M2W !== '0' && fs.existsSync(BASE_SNAP + '.m2wgpu'))
const OUT_SNAP = process.env.OUT_SNAPSHOT || path.join(REPO, '.simuweb-x86/snapshots/warm-lean-snapshot-27.3.snap')
const OUT_CACHE = process.env.OUT_CACHE || path.join(REPO, '.simuweb-x86/snapshots/cache-27.3.img')
const RUNTIME = process.env.SIMUWEB_RUNTIME_ROOT || path.join(REPO, '.simuweb-x86/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.3.simruntime/Contents/Resources/RuntimeRoot')
const DEMO_SRC = process.env.LIVE_DEMO_SRC || path.join(REPO, 'artifacts/demo-apps')
const PORT = Number(process.env.LIVE_TOUCH_PORT || 5220)
const BRIDGE = `http://127.0.0.1:${PORT}`
const APPS = (process.env.PRELOAD_APPS || 'com.apple.Batteries,com.apple.mobileslideshow').split(',').map(s => s.trim()).filter(Boolean)
const GO_HOME = process.env.PRELOAD_HOME !== '0'
const LOG = process.env.CREATE_LOG || path.join(REPO, '.simuweb-x86/snapshots/create-lean-snapshot.log')
const HOST_LOG = process.env.CREATE_HOST_LOG || path.join(REPO, '.simuweb-x86/snapshots/create-lean-host.log')
const TRIGGER = path.join(WORK, 'snapshot-trigger')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const logFile = fs.createWriteStream(LOG, { flags: 'w' })
function log(...a) { const line = new Date().toISOString() + ' ' + a.join(' '); console.log(line); logFile.write(line + '\n') }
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
async function dex(cmd, timeoutSec = 20, totalMs) {
  const t0 = Date.now()
  try {
    const r = await fetchJson(BRIDGE + '/debug/exec', totalMs || (timeoutSec + 10) * 1000, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd, timeoutSec }),
    })
    return r.json || { ok: false, error: `http ${r.status}: ${r.text.slice(0, 200)}`, ms: Date.now() - t0 }
  } catch (e) { return { ok: false, error: String(e?.message ?? e), ms: Date.now() - t0 } }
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

// ---- 0. deploy the Xcode-built sample apps into the 9p work share ----
// The v19 snapshot already has bind mounts for these paths:
//   /demo-apps/UIKitDemo.app/UIKitDemo        -> /runtime/Applications/Maps.app/Maps   (unused)
//   /demo-apps/SwiftUIDemo.app/SwiftUIDemo    -> /runtime/Applications/Photos.app/Photos
//   /demo-apps/MetalDemo.app/MetalDemo        -> /runtime/Applications/MobileSafari.app/MobileSafari (unused)
// The UIKit Demo uses the free Batteries.app slot, bind-mounted at runtime:
// launching com.apple.Maps through the control socket fails with an invalid
// process, so Maps is left unused and its old preloaded process is killed.
// Only two apps are preloaded: three apps fill the 4 GiB guest and the next
// 9p request after resuming SwiftUI fails its order-5 page allocation.
const deploy = [
  ['UIKitDemo.app/UIKitDemo', 'UIKitDemo.app/UIKitDemo'],
  ['SwiftUIDemo.app/SwiftUIDemo', 'SwiftUIDemo.app/SwiftUIDemo'],
  ['slot-Batteries.plist', 'slot-Batteries.plist'],
  ['slot-Photos.plist', 'slot-Photos.plist'],
]
for (const f of fs.readdirSync(WORK)) if (/^preload-.*\.png$/.test(f)) { try { fs.rmSync(path.join(WORK, f), { force: true }) } catch {} }
for (const [src, dst] of deploy) {
  const s = path.join(DEMO_SRC, src), d = path.join(WORK, 'demo-apps', dst)
  if (!fs.existsSync(s)) {
    log(`CREATE_LEAN_SNAPSHOT_FAIL missing ${s}; run scripts/build-demo-apps.sh first`)
    process.exit(1)
  }
  fs.mkdirSync(path.dirname(d), { recursive: true })
  fs.copyFileSync(s, d)
}
log('deployed sample apps from', DEMO_SRC, 'm2w=' + M2W)

// ---- 1. clone cache + clean work flags ----
for (const f of [OUT_CACHE, OUT_CACHE + '.kwsnap']) { try { fs.rmSync(f, { force: true }) } catch {} }
log('cloning cache image', BASE_CACHE, '->', OUT_CACHE)
{
  const r = spawnSync('cp', ['-c', BASE_CACHE, OUT_CACHE], { stdio: 'inherit' })
  if (r.status !== 0) spawnSync('cp', [BASE_CACHE, OUT_CACHE], { stdio: 'inherit' })
  if (fs.existsSync(BASE_CACHE + '.kwsnap')) fs.copyFileSync(BASE_CACHE + '.kwsnap', OUT_CACHE + '.kwsnap')
}
for (const f of ['appout.log', 'apperr.log', 'snapshot-trigger']) rmWork(f)
try { fs.rmSync(TRIGGER, { force: true }) } catch {}
try { fs.rmSync(OUT_SNAP, { force: true }) } catch {}
try { fs.rmSync(OUT_SNAP + '.tmp', { force: true }) } catch {}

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
  LIVE_M2W: M2W ? '1' : '0',
  ...(M2W ? { LIVE_M2W_STATE: OUT_SNAP + '.m2wgpu' } : {}),
  LIVE_GUEST_WATCH: '0',
  LIVE_SNAPSHOT_SAVE: OUT_SNAP,
  LIVE_SNAPSHOT_TRIGGER: TRIGGER,
  LIVE_LOG: '/tmp/opencode/create-lean-guest.log',
}
const host = spawn('deno', ['run', '-A', 'scripts/run-live-node.mjs'], { cwd: REPO, env, stdio: ['ignore', out, out], detached: true })
let hostExit = null
host.on('exit', (code, sig) => { hostExit = { code, sig } })
log('host spawned pid=' + host.pid)

const ctlCmd = (json) => {
  const j = json.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/'/g, `'\\''`)
  return `LD=""; for q in $(pgrep -x mldr); do c=$(sudo -n cat /proc/$q/cmdline 2>/dev/null | tr '\\0' ' '); case "$c" in /Volumes/SystemRoot/runtime/sbin/launchd_sim*) LD=$q;; esac; done; sudo -n nsenter -t $LD -m -- perl -MIO::Socket::UNIX -e 'my $s=IO::Socket::UNIX->new(Type=>SOCK_STREAM,Peer=>"/work/device-a64/data/tmp/simuweb-home.sock") or die "connect: $!\\n"; print $s "${j}\\n"; my $l=<$s>; print $l // "EOF\\n";'`
}
async function ctl(obj, timeoutSec = 15) {
  const r = await dex(ctlCmd(JSON.stringify(obj)), timeoutSec, (timeoutSec + 8) * 1000)
  const text = (r.stdout || '').trim()
  try { return JSON.parse(text.split('\n').pop()) } catch { return { error: r.error || text || 'no reply' } }
}
async function runScript(name, text, timeoutSec = 25, totalMs = 45000) {
  const r = await dex(`echo ${b64(text)} | base64 -d > /tmp/${name}; sudo -n sh /tmp/${name}`, timeoutSec, totalMs)
  return { ok: !!r.ok, out: (r.stdout || '').replace(/\s+/g, ' ').trim(), err: (r.stderr || '').replace(/\s+/g, ' ').trim(), raw: r }
}
// Never snapshot while mtlvk is still executing a command buffer: the paused CB would resume in the restored VM
// and can block the host main thread for minutes. Wait until the last mtlvk hang report is resolved and the frame
// ring has been still for 2.5 s.
function mtlvkInflight() {
  try {
    let inflight = false
    for (const l of fs.readFileSync(path.join(WORK, 'gpu/a64/mtlvk.log'), 'utf8').split('\n')) {
      if (l.includes('mtlvk hang:') && l.includes('not complete')) inflight = true
      else if (l.includes('mtlvk hang:') && l.includes('completed after')) inflight = false
    }
    return inflight
  } catch { return false }
}
function m2wStatus() {
  try { return JSON.parse(fs.readFileSync(path.join(WORK, 'm2w-host.status'), 'utf8')) } catch { return null }
}
async function waitCompositorIdle(maxMs = 30000) {
  const t0 = Date.now()
  let quietSince = 0
  while (Date.now() - t0 < maxMs) {
    let quiet
    if (M2W) {
      const st = m2wStatus()
      quiet = !!(st && st.ready && !st.busy && !st.error)
    } else quiet = !mtlvkInflight()
    if (!quiet) quietSince = 0
    else { if (!quietSince) quietSince = Date.now(); if (Date.now() - quietSince >= 2000) return true }
    await sleep(200)
  }
  return false
}

try {
  const tRestore = Date.now()
  const ready = await waitFor(async () => {
    if (hostExit) throw new Error('host exited during restore: ' + JSON.stringify(hostExit))
    const h = await getHealth(1000)
    return h && h.restored && h.daemon ? h : null
  }, 40000, 300)
  if (!ready) throw new Error('bridge/daemon not ready within 40s')
  log(`RESTORE_READY ms=${Date.now() - tRestore} launchdPid=${ready.daemon.launchdPid} guestPid=${ready.daemon.guestPid}`)

  // ---- 3. find launchd_sim, bind slot Info.plists, kill old preloaded apps ----
  const ids = await dex(`for q in $(pgrep -x mldr); do c=$(sudo -n cat /proc/$q/cmdline 2>/dev/null | tr "\\0" " "); case "$c" in */backboardd*) echo BB=$q;; /Volumes/SystemRoot/runtime/sbin/launchd_sim*) echo LD=$q;; esac; done`, 8)
  const ldPid = Number((/LD=(\d+)/.exec(ids.stdout || '') || [])[1] || 0)
  const bbPid = Number((/BB=(\d+)/.exec(ids.stdout || '') || [])[1] || 0)
  log(`PIDS ld=${ldPid} bb=${bbPid}`)
  if (!ldPid) throw new Error('launchd_sim pid not found')

  // A v20 base already carries these bind mounts (and the source paths in
  // /work are updated above), so only mount targets that are still plain files.
  const mountScript = `#!/bin/sh
mount_one() {
  src=$1; dst=$2
  if grep -q " $dst " /proc/self/mountinfo; then echo "already $dst"; else mount --bind "$src" "$dst" || exit 1; echo "bound $dst"; fi
}
mount_one /work/demo-apps/UIKitDemo.app/UIKitDemo /runtime/Applications/Batteries.app/Batteries
mount_one /work/demo-apps/slot-Batteries.plist /runtime/Applications/Batteries.app/Info.plist
mount_one /work/demo-apps/slot-Photos.plist /runtime/Applications/Photos.app/Info.plist
echo SLOT_PLISTS_BOUND
`
  let r = await dex(`echo ${b64(mountScript)} | base64 -d > /tmp/lean_mounts.sh; sudo -n nsenter -t ${ldPid} -m -- sh /tmp/lean_mounts.sh`, 10, 20000)
  const plistsBound = /SLOT_PLISTS_BOUND/.test(r.stdout || '')
  log(`SLOT_PLISTS ok=${plistsBound} out=${(r.stdout || '').replace(/\s+/g, ' ').trim().slice(0, 200)} err=${(r.stderr || '').trim().slice(0, 160)}`)
  if (!plistsBound) throw new Error('slot Info.plist binds failed')

  // Kill the old preloaded Maps/UIKitDemo process from v19 and any other demo
  // processes so the host starts the new binaries cold for preloading.
  const killOld = `#!/bin/sh
for pat in "Maps.app/Maps" "Photos.app/Photos" "MobileSafari.app/MobileSafari" "Batteries.app/Batteries" "Preferences.app/Preferences"; do
  for p in $(ps -eo pid,args | awk -v pat="$pat" 'index($0, pat) && !/awk/ {print $1}'); do kill -9 $p 2>/dev/null; done
done
sleep 2
ps -eo pid,args | grep -aE 'Maps.app/Maps|Photos.app/Photos|MobileSafari.app/MobileSafari|Batteries.app/Batteries' | grep -v grep | cut -c1-90
echo KILL_OLD_DONE
`
  const ko = await runScript('lean_kill_old.sh', killOld, 15, 30000)
  log(`KILL_OLD ok=${ko.ok} out=${ko.out.slice(0, 200)} err=${ko.err.slice(0, 100)}`)
  await sleep(2000)

  // Quiesce the CPU spinners (DataMigration loops forever after restore on this
  // stack) so the first app launch is not starved by them.
  const preClean = `#!/bin/sh
for round in 1 2 3; do
  for p in $(ps -eo pid,args | awk '/\\/usr\\/libexec\\/(profiled|tccd)|ManagedSettingsAgent|SystemStatusServer.framework\\/Support\\/systemstatusd|datamigrator|DataMigration|migrationpluginwrapper|carkitd/ && !/awk/ {print $1}'); do kill -9 $p 2>/dev/null; done
  sleep 1
done
sync
free -m | head -2
echo preclean_done
`
  // Keep tccd alive during preload; it is harmless once idle.
  const preCleanSafe = preClean.replace('(profiled|tccd)', '(profiled)')
  const pre = await runScript('lean_preclean.sh', preCleanSafe, 25, 40000)
  log(`PRECLEAN ok=${pre.ok} out=${pre.out.slice(0, 200)} err=${pre.err.slice(0, 120)}`)

  // ---- 4. preload the sample apps through the lean host control socket ----
  // First launches can spend minutes in software pipeline compilation (a 31-pass app launch CB took ~168 s on
  // lavapipe). The host main thread is blocked while that runs, so ctl calls time out: keep polling state with a
  // short timeout, never queue picture requests while the host is busy, and wait for a fresh painted picture.
  const preloaded = []
  for (const bundle of APPS) {
    let before = await ctl({ ask: 'state' }, 8)
    if (before?.error) {
      for (let i = 0; i < 24 && before?.error; i++) { await sleep(5000); before = await ctl({ ask: 'state' }, 8) }
    }
    log(`PRELOAD ${bundle} before=${JSON.stringify(before).slice(0, 220)}`)
    let lr = await ctl({ ask: 'launch', bundle }, 15)
    log(`LAUNCH ${bundle} -> ${JSON.stringify(lr).slice(0, 200)}`)
    const t0 = Date.now()
    let seen = null
    let readyAt = 0
    let lastState = null
    let lastLog = 0
    let retried = false
    let lastRetryAt = Date.now()
    while (Date.now() - t0 < 480000) {
      await sleep(2000)
      const st = await ctl({ ask: 'state' }, 6)
      lastState = st
      if (st?.error) {
        if (Date.now() - lastLog > 15000) { lastLog = Date.now(); log(`  waiting ${bundle} ${Math.round((Date.now() - t0) / 1000)}s host busy (${st.error})`) }
        continue
      }
      const apps = Array.isArray(st.apps) ? st.apps : []
      const mine = apps.find((a) => a.bundle === bundle)
      if (!mine && !retried && Date.now() - t0 > 15000) {
        retried = true
        log(`  retry launch ${bundle}`)
        lr = await ctl({ ask: 'launch', bundle }, 15)
        log(`  retry -> ${JSON.stringify(lr).slice(0, 160)}`)
      }
      if (mine && mine.front && mine.layers > 0) {
        seen = mine
        if (!readyAt) { readyAt = Date.now(); log(`APP_READY ${bundle} pid=${mine.pid} layers=${mine.layers} in ${Math.round(readyAt - t0)} ms`) }
        if (Date.now() - readyAt >= 8000) break
      } else if (seen && Date.now() - readyAt >= 8000) break
      if (Date.now() - lastLog > 15000) { lastLog = Date.now(); log(`  waiting ${bundle} ${Math.round((Date.now() - t0) / 1000)}s state=${JSON.stringify(st).slice(0, 240)}`) }
    }
    if (!seen) {
      log(`WARN ${bundle} did not reach front+layers within 480s lastState=${JSON.stringify(lastState).slice(0, 260)}`)
    } else {
      preloaded.push({ bundle, pid: seen.pid, layers: seen.layers })
      // SwiftUI paints its first frame 15-25 s after the scene reports layers on this software renderer, and the
      // first real app frames can block the host for minutes while pipelines compile. Poll only when the host is
      // responsive; at 1x a painted 402x874 PNG is ~18 KB while a blank one is a few KB, and the file must be
      // fresh from this call.
      let painted = false, lastSize = 0
      const png = path.join(WORK, `preload-${bundle}.png`)
      let lastPicLog = 0
      for (let k = 0; k < 40 && !painted; k++) {
        await sleep(k === 0 ? 6000 : 8000)
        const probe = await ctl({ ask: 'state' }, 5)
        if (probe?.error) {
          if (Date.now() - lastPicLog > 15000) { lastPicLog = Date.now(); log(`  painting ${bundle} host busy (${probe.error})`) }
          continue
        }
        try { fs.rmSync(png, { force: true }) } catch {}
        const picAt = Date.now()
        const pic = await ctl({ ask: 'picture', pid: seen.pid, path: `/Volumes/SystemRoot/work/preload-${bundle}.png` }, 120)
        let st = null
        try { st = fs.statSync(png) } catch {}
        lastSize = st ? st.size : 0
        const fresh = st && st.mtimeMs >= picAt - 500
        log(`PICTURE ${bundle} try=${k + 1} bytes=${lastSize} fresh=${!!fresh} ${JSON.stringify(pic).slice(0, 120)}`)
        if (fresh && lastSize > 8000) painted = true
      }
      if (!painted) log(`WARN ${bundle} snapshot still ${lastSize} bytes after waiting for first frame`)
    }
    await sleep(1500)
  }
  log(`PRELOADED ${JSON.stringify(preloaded)}`)

  // ---- 5. go home (keep apps warm in the background) ----
  if (GO_HOME) {
    let hr = await ctl({ ask: 'goHome' }, 15)
    for (let i = 0; i < 24 && hr?.error; i++) { await sleep(5000); hr = await ctl({ ask: 'goHome' }, 15) }
    log(`GO_HOME -> ${JSON.stringify(hr).slice(0, 240)}`)
    await sleep(2500)
    let st = await ctl({ ask: 'state' }, 15)
    for (let i = 0; i < 24 && st?.error; i++) { await sleep(5000); st = await ctl({ ask: 'state' }, 15) }
    log(`STATE_HOME ${JSON.stringify(st).slice(0, 500)}`)
  }

  // ---- 6. cleanup + resume stopped tasks + save snapshot ----
  const cleanup = `#!/bin/sh
for round in 1 2 3; do
  for p in $(ps -eo pid,args | awk '/\\/usr\\/libexec\\/(profiled|tccd)|ManagedSettingsAgent|SystemStatusServer.framework\\/Support\\/systemstatusd|datamigrator|DataMigration|migrationpluginwrapper|carkitd/ && !/awk/ {print $1}'); do kill -9 $p 2>/dev/null; done
  sleep 1
done
loops=$(ps -eo pid,args | awk '/[m]emguard\\.sh|[o]omguard\\.sh|[n]icepref\\.sh|[f]ixudot-watch\\.sh|[w]atchdog\\.sh|[s]b-snap\\.sh/ {print $1}' | tr '\\n' ' ')
[ -n "$loops" ] && kill -9 $loops 2>/dev/null
for p in $(ps -eo pid,args | awk '/MTLCompilerService/ && !/awk/ {print $1}'); do kill -9 $p 2>/dev/null; done
# Keep fontservicesd running: it was killed here before, so the first app
# render after restore raced its cold start and drew fallback fonts. It is
# small (~140 MB) and the 1x display + streaming sync leave plenty of RAM.
[ -f /work/quiesce.sh ] && sh /work/quiesce.sh
for p in $(pgrep -f 'SimuWebHost$') $(ps -eo pid,args | awk '/[b]ackboardd$/ {print $1}') $(ps -eo pid,args | awk '/[m]etalhostd$/ {print $1}') $(ps -eo pid,args | awk '/[m]tlvk \\/dev/ {print $1}') $(ps -eo pid,args | awk '/[m]2w_server / {print $1}') $(ps -eo pid,args | awk '/sbin\\/launchd_sim/ {print $1}'); do [ -e /proc/$p ] && echo -1000 > /proc/$p/oom_score_adj 2>/dev/null; done
sync
free -m | head -2
echo ---PS---
ps -eo pid,stat,pcpu,rss,args | sort -k4 -nr | head -14 | cut -c1-110
echo ---CONT---
for d in /proc/[0-9]*; do s=$(grep "^State:" $d/status 2>/dev/null); case "$s" in *T*) kill -CONT \${d#/proc/} 2>/dev/null;; esac; done
echo CONT_OK
`
  const cl = await runScript('lean_cleanup.sh', cleanup, 30, 50000)
  log(`CLEANUP ok=${cl.ok} out=${cl.out.slice(0, 700)} err=${cl.err.slice(0, 120)}`)
  await sleep(3000)
  const idle = await waitCompositorIdle(600000)
  log(`COMPOSITOR_IDLE ${idle}`)
  if (!idle) throw new Error('compositor did not become idle before snapshot')

  rmWork('snapshot-trigger')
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
  try {
    const fd = fs.openSync(OUT_SNAP, 'r')
    const head = Buffer.alloc(1024 * 1024)
    fs.readSync(fd, head, 0, head.length, 0)
    fs.closeSync(fd)
    const hlen = head.readUInt32LE(8)
    const h = JSON.parse(head.subarray(12, 12 + hlen).toString())
    log(`SNAPSHOT_HEADER cpus=${h.cpus} memoryBytes=${h.memoryBytes} chunks=${h.chunks} disks=${JSON.stringify(h.disks?.map((d) => ({ name: d.name, gen: d.gen, identity: d.identity })))}`)
  } catch (e) { log('header parse failed: ' + e.message) }
  log('CREATE_LEAN_SNAPSHOT_DONE')
} catch (e) {
  log('CREATE_LEAN_SNAPSHOT_FAIL ' + (e?.stack || e))
  process.exitCode = 1
} finally {
  try { if (!hostExit) process.kill(-host.pid, 'SIGKILL') } catch {}
  try { if (!hostExit) process.kill(host.pid, 'SIGKILL') } catch {}
  logFile.end()
}
