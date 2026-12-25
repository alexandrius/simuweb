// Browser-side React Native workspace controller.
//
// Metro and the workspace toolchain run entirely inside the tab's WASM Linux
// guest (Node is provided by the guest's /usr/lib/kw shim; Metro starts as a
// guest process on 127.0.0.1:8081). The page only:
//   - starts the guest Metro server and waits for /status
//   - snapshots the editable workspace through the 9p workspaceFs
//   - wakes Metro on host-side edits (invalidate browser FS cache + guest touch)
//   - fetches the rebuilt bundle into /work/rn/index.bundle and bumps the
//     reload token consumed by the native app
// The local server no longer spawns Metro, runs hermesc or watches files.

const IGNORE_DIRS = new Set(['node_modules', '.git', '.bundle', 'ios', 'android', 'build', 'Pods', '__tests__', 'vendor', '.gradle'])
const SOURCE_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.json', '.mjs', '.cjs'])
const METRO_PORT = 8081
const BUNDLE_URL = `http://127.0.0.1:${METRO_PORT}/index.bundle?platform=ios&dev=false&minify=false&modulesOnly=false&runModule=true`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"
const parentOf = (p) => p === '/' ? '/' : p.slice(0, p.lastIndexOf('/')) || '/'

async function sha1(bytes) {
  const h = await crypto.subtle.digest('SHA-1', bytes)
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function createBrowserRn({ exec, workFs, workspaceFs, state, log = () => {}, setStatus = () => {}, onReload = null }) {
  const rn = state.rn
  let startPromise = null
  let metroReady = false
  let snapshot = null
  let watcherTimer = null
  let rebuildRunning = false
  let pendingRebuild = null

  async function ensureWorkDir(p) {
    const parts = p.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur += '/' + part
      try { await workFs.mkdir(cur, 0o755) } catch (e) {
        if (e?.code === 'EEXIST') continue
        let isDir = false
        try { isDir = (await workFs.getattr(cur)).type === 'dir' } catch {}
        if (!isDir) throw e
      }
    }
  }
  async function writeWorkFile(p, bytes, mode = 0o644) {
    await ensureWorkDir(parentOf(p))
    let f
    try { f = await workFs.create(p, mode) } catch {
      f = await workFs.open(p, { write: true, create: true, truncate: true })
      try { await f.setattr({ mode }) } catch {}
    }
    try { await f.write(0, bytes) } finally { await f.close() }
  }

  async function run(cmd, timeout = 15000) {
    const r = await exec(cmd, timeout)
    return { code: r?.exitCode ?? 0, stdout: r?.stdout || '', stderr: r?.stderr || '' }
  }

  async function ensureNode() {
    setStatus('Preparing guest Node…', 'busy')
    const r = await run('node -v', 180000)
    if (r.code !== 0) throw new Error('guest Node unavailable: ' + (r.stderr || r.stdout || '').trim().slice(-500))
    const ver = r.stdout.trim().split('\n').pop()
    if (ver) log(`[rn] guest Node ${ver}`, 'ok')
  }

  async function ensureCache() {
    const cmd = `cd /workspace && if [ ! -d .metro-cache-tmp/metro-cache ] && [ -f .metro-cache.tar.gz ]; then tar -xzf .metro-cache.tar.gz -C /workspace && echo CACHE_EXTRACTED; fi; mkdir -p .metro-cache-tmp`
    const r = await run(cmd, 120000)
    if (r.code !== 0) throw new Error('could not prepare Metro cache in /workspace: ' + (r.stderr || r.stdout).trim().slice(-500))
    if ((r.stdout || '').includes('CACHE_EXTRACTED')) {
      // New files came through the workspace 9p server; make sure the page's
      // stat/list caches see the freshly extracted tree.
      try { workspaceFs.invalidate(['/.metro-cache-tmp']) } catch {}
    }
  }

  async function startMetroServer() {
    const cmd = `cd /workspace && TMPDIR=/workspace/.metro-cache-tmp CI=1 SIMUWEB_RN_PROJECT=/workspace setsid node -r /work/rn-metro-preload.cjs node_modules/react-native/cli.js start --port ${METRO_PORT} >/tmp/metro.log 2>&1 < /dev/null & echo $!`
    const r = await run(cmd, 15000)
    if (r.code !== 0) throw new Error('could not start guest Metro: ' + (r.stderr || r.stdout).trim().slice(-500))
  }

  async function waitForMetro(timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs
    let last = ''
    while (Date.now() < deadline) {
      const r = await run(`curl -fsS -m 2 http://127.0.0.1:${METRO_PORT}/status 2>&1 || true`, 6000)
      last = (r.stdout || r.stderr || '').trim()
      if (last.includes('packager-status:running')) {
        metroReady = true
        state.metroInGuest = true
        log(`[rn] in-browser guest Metro ready on guest :${METRO_PORT}`, 'ok')
        return true
      }
      await sleep(300)
    }
    const tail = (await run('tail -30 /tmp/metro.log 2>&1', 5000)).stdout || ''
    throw new Error(`guest Metro did not become ready: ${last}\n${tail.slice(-1200)}`)
  }

  async function ensureStarted() {
    if (metroReady) return
    if (startPromise) return startPromise
    startPromise = (async () => {
      try {
        await ensureNode()
        setStatus('Preparing in-browser Metro…', 'busy')
        await ensureCache()
        await startMetroServer()
        await waitForMetro(120000)
      } catch (e) {
        metroReady = false
        state.metroInGuest = false
        throw e
      } finally {
        startPromise = null
      }
    })()
    return startPromise
  }

  async function fetchBundle(timeoutMs = 120000) {
    await ensureWorkDir('/rn')
    const secs = Math.max(5, Math.floor(timeoutMs / 1000))
    const one = `curl -fsS -m ${secs} -o /work/rn/index.bundle ${shQuote(BUNDLE_URL)} && stat -c %s /work/rn/index.bundle`
    const r = await run(`sudo -n sh -c ${shQuote(one)}`, timeoutMs + 15000)
    if (r.code !== 0) {
      const tail = (await run('tail -30 /tmp/metro.log 2>&1', 5000)).stdout || ''
      throw new Error('guest Metro bundle failed: ' + (r.stderr || r.stdout || '').trim().slice(-400) + (tail ? '\n' + tail.slice(-800) : ''))
    }
    const bytes = Number((r.stdout || '').trim().split('\n').pop())
    if (!Number.isFinite(bytes) || bytes <= 0) throw new Error('guest Metro returned an empty bundle: ' + r.stdout)
    return bytes
  }

  async function writeToken(version, bytes, reload) {
    const token = `${version}-${Date.now()}-${++rn.seq}`
    await writeWorkFile('/rn/reload.token', new TextEncoder().encode(token + '\n'), 0o644)
    rn.version = version
    rn.token = token
    rn.lastBundleBytes = bytes
    rn.lastError = null
    if (reload) rn.reloads++
  }

  async function computeSourceSnapshot() {
    const files = new Map()
    const walk = async (dir) => {
      let ents
      try { ents = await workspaceFs.freshList(dir) } catch (e) {
        if (dir === '/') throw e
        return
      }
      ents = ents.slice().sort((a, b) => a.name.localeCompare(b.name))
      for (const ent of ents) {
        if (ent.name.startsWith('.')) continue
        const full = dir === '/' ? '/' + ent.name : dir + '/' + ent.name
        if (ent.type === 'dir') {
          if (IGNORE_DIRS.has(ent.name)) continue
          await walk(full)
          continue
        }
        if (ent.type !== 'file') continue
        if (ent.name === 'package-lock.json' || ent.name === 'yarn.lock') continue
        const dot = ent.name.lastIndexOf('.')
        const ext = dot >= 0 ? ent.name.slice(dot).toLowerCase() : ''
        if (!SOURCE_EXT.has(ext)) continue
        let bytes
        try { bytes = await workspaceFs.freshRead(full) } catch { continue }
        files.set(full, await sha1(bytes))
      }
    }
    await walk('/')
    const list = [...files.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([p, h]) => p + '\0' + h).join('\0')
    const version = (await sha1(new TextEncoder().encode(list))).slice(0, 16)
    return { version, files }
  }

  function diffSnapshots(prev, next) {
    const changed = []
    for (const [p, h] of next.files) if (prev.files.get(p) !== h) changed.push(p)
    for (const p of prev.files.keys()) if (!next.files.has(p)) changed.push(p)
    return changed
  }

  async function wakeGuestMetro(paths) {
    const existing = paths.filter((p) => p && p !== '/')
    if (!existing.length) return
    const words = existing.map((p) => shQuote('/workspace' + p)).join(' ')
    // 9p does not deliver host-side inotify events; utimes/touch from inside
    // the guest makes the file map watcher re-read the invalidated file.
    await run(`touch -- ${words}`, 10000).catch(() => {})
  }

  async function rebuild(prev, next, changed) {
    const changedDirs = changed.map(parentOf)
    workspaceFs.invalidate([...changed, ...changedDirs])
    try {
      setStatus('Bundling in guest Metro…', 'busy')
      if (changed.length) await wakeGuestMetro(changed)
      await sleep(150)
      let bytes
      try {
        bytes = await fetchBundle(120000)
      } catch (e) {
        await sleep(700)
        bytes = await fetchBundle(120000)
      }
      await writeToken(next.version, bytes, true)
      log(`[rn] reload v${next.version} (${bytes} bytes) — Metro in tab guest`, 'ok')
      setStatus(`Reloaded · v${next.version}`, 'ok')
      if (onReload) { try { onReload(next.version) } catch {} }
    } catch (e) {
      rn.lastError = String(e?.message || e)
      setStatus('Bundle error — see logs', 'err')
      log('[rn] reload failed: ' + (e?.stack || e), 'err')
    }
  }

  async function queueRebuild(prev, next) {
    pendingRebuild = { prev, next }
    if (rebuildRunning) return
    rebuildRunning = true
    try {
      while (pendingRebuild) {
        const job = pendingRebuild
        pendingRebuild = null
        const changed = diffSnapshots(job.prev, job.next)
        if (!changed.length) continue
        await rebuild(job.prev, job.next, changed)
      }
    } finally {
      rebuildRunning = false
    }
  }

  async function startWatcher() {
    if (watcherTimer) return
    if (!snapshot) snapshot = await computeSourceSnapshot()
    let checking = false
    watcherTimer = setInterval(async () => {
      if (checking) return
      checking = true
      try {
        const next = await computeSourceSnapshot()
        const prev = snapshot
        if (!prev || next.version === prev.version) return
        snapshot = next
        await queueRebuild(prev, next)
      } catch (e) {
        rn.lastError = String(e?.message || e)
      } finally {
        checking = false
      }
    }, 600)
  }

  async function readWorkspaceName() {
    try {
      const pkg = JSON.parse(new TextDecoder().decode(await workspaceFs.freshRead('/package.json')))
      return pkg.name || 'ReactNativeDemo'
    } catch { return 'ReactNativeDemo' }
  }

  async function syncInitial() {
    await ensureStarted()
    setStatus('Bundling initial app in guest Metro…', 'busy')
    snapshot = await computeSourceSnapshot()
    const bytes = await fetchBundle(150000)
    await writeToken(snapshot.version, bytes, false)
    log(`[rn] cache ready v${snapshot.version} (${bytes} bytes) — Metro in tab guest`, 'ok')
    return { name: await readWorkspaceName(), version: snapshot.version, bytes }
  }

  return {
    syncInitial,
    startWatcher,
    ensureStarted,
    get version() { return rn.version },
    get metroReady() { return metroReady },
    get snapshot() { return snapshot },
    async stop() {
      if (watcherTimer) clearInterval(watcherTimer)
      watcherTimer = null
    },
  }
}
