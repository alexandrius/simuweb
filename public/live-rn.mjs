// Browser-side React Native workspace controller.
//
// The page builds the app's Metro-compatible bundle itself with Babel
// standalone + flow-parser over workspaceFs (see live-rn-packager.mjs). The
// terminal/workspace toolchain still lives in the tab's Linux guest, but the
// guest no longer needs to start Node or Metro for live reload. The page:
//   - snapshots the editable workspace for change detection
//   - transforms/resolves the module graph in the tab (incremental per-file cache)
//   - writes /work/rn/index.bundle and bumps /work/rn/reload.token for the
//     native app's watcher
// The local server only serves static/vendored assets and workspace file I/O.

import { createBrowserPackager } from './live-rn-packager.mjs'

const IGNORE_DIRS = new Set(['node_modules', '.git', '.bundle', 'ios', 'android', 'build', 'Pods', '__tests__', 'vendor', '.gradle'])
const SOURCE_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.json', '.mjs', '.cjs'])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const parentOf = (p) => p === '/' ? '/' : p.slice(0, p.lastIndexOf('/')) || '/'
async function sha1(bytes) {
  const h = await crypto.subtle.digest('SHA-1', bytes)
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function createBrowserRn({ workFs, workspaceFs, state, log = () => {}, setStatus = () => {}, onReload = null }) {
  const rn = state.rn
  const packager = createBrowserPackager({ workspaceFs, log })
  let snapshot = null
  let watcherTimer = null
  let rebuildRunning = false
  let pendingRebuild = null
  let packagerReady = false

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

  async function writeBundle(build) {
    const bytes = new TextEncoder().encode(build.code)
    await writeWorkFile('/rn/index.bundle', bytes, 0o644)
    build.bytes = bytes.length
    return bytes.length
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

  async function rebuild(prev, next, changed) {
    const t0 = performance.now()
    const changedDirs = changed.map(parentOf)
    workspaceFs.invalidate([...changed, ...changedDirs])
    try {
      setStatus('Bundling in browser…', 'busy')
      packager.invalidate(changed)
      const build = await packager.build({ changed })
      const bytes = await writeBundle(build)
      await writeToken(next.version, bytes, true)
      log(`[rn] reload v${next.version} (${build.modules} modules, ${bytes} bytes, ${build.transforms} transformed, ${build.cacheHits} cached, build ${build.buildMs} ms, total ${Math.round(performance.now() - t0)} ms) — browser bundler`, 'ok')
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
    }, 350)
  }

  async function readWorkspaceName() {
    try {
      const pkg = JSON.parse(new TextDecoder().decode(await workspaceFs.freshRead('/package.json')))
      return pkg.name || 'ReactNativeDemo'
    } catch { return 'ReactNativeDemo' }
  }

  async function ensureStarted() {
    if (packagerReady) return
    const t0 = performance.now()
    await packager.preload()
    packagerReady = true
    state.metroInGuest = false
    state.bundlerInBrowser = true
    rn.bundler = 'browser'
    log(`[rn] in-browser packager ready in ${Math.round(performance.now() - t0)} ms`)
  }

  async function syncInitial() {
    await ensureStarted()
    setStatus('Bundling initial app in browser…', 'busy')
    snapshot = await computeSourceSnapshot()
    const build = await packager.build({ changed: null })
    const bytes = await writeBundle(build)
    await writeToken(snapshot.version, bytes, false)
    rn.bundler = 'browser'
    state.bundlerInBrowser = true
    state.metroInGuest = false
    log(`[rn] initial bundle ready v${snapshot.version} (${build.modules} modules, ${bytes} bytes, build ${build.buildMs} ms) — browser bundler`, 'ok')
    return { name: await readWorkspaceName(), version: snapshot.version, bytes }
  }

  return {
    syncInitial,
    startWatcher,
    ensureStarted,
    get version() { return rn.version },
    get ready() { return packagerReady },
    get snapshot() { return snapshot },
    packager,
    async stop() {
      if (watcherTimer) clearInterval(watcherTimer)
      watcherTimer = null
    },
  }
}
