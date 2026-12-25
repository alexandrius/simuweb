// Local React Native live-reload bridge for the workspace page.
//
// Watches the React Native workspace source (via a cheap content fingerprint),
// proxies Metro's iOS bundle over HTTP, and lets the page know when the source
// changed so it can sync the bundle into the guest work tree and trigger the
// prebuilt native app's in-app live reload.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.bundle', 'ios', 'android', 'build', 'Pods',
  '__tests__', 'vendor', '.gradle',
])
const SOURCE_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.json', '.mjs', '.cjs'])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function createRnLive({ projectDir, port = 8081, log = () => {} }) {
  const abs = path.resolve(projectDir)
  const name = path.basename(abs)
  const exists = fs.existsSync(path.join(abs, 'package.json')) && fs.existsSync(path.join(abs, 'App.tsx'))
  let metro = null
  let metroReady = false
  let logTail = []
  let shuttingDown = false

  function capture(chunk) {
    const s = chunk.toString('utf8')
    logTail.push(s)
    if (logTail.length > 120) logTail.splice(0, logTail.length - 120)
  }

  function sourceFingerprint() {
    if (!exists) return 'missing'
    const h = crypto.createHash('sha1')
    const files = []
    const walk = (dir, rel = '') => {
      let ents = []
      try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      ents.sort((a, b) => a.name.localeCompare(b.name))
      for (const ent of ents) {
        if (ent.name.startsWith('.')) continue
        const r = rel ? rel + '/' + ent.name : ent.name
        if (ent.isDirectory()) {
          if (IGNORE_DIRS.has(ent.name)) continue
          walk(path.join(dir, ent.name), r)
          continue
        }
        if (!ent.isFile()) continue
        if (ent.name === 'package-lock.json' || ent.name === 'yarn.lock') continue
        if (!SOURCE_EXT.has(path.extname(ent.name).toLowerCase())) continue
        files.push([r, path.join(dir, ent.name)])
      }
    }
    walk(abs)
    for (const [rel, file] of files) {
      h.update(rel)
      h.update('\0')
      try { h.update(fs.readFileSync(file)) } catch { h.update('?') }
      h.update('\0')
    }
    return h.digest('hex').slice(0, 16)
  }

  function startMetro() {
    if (shuttingDown) return null
    if (metro && metro.exitCode === null) return metro
    if (!exists) return null
    const cli = path.join(abs, 'node_modules/react-native/cli.js')
    const bin = path.join(abs, 'node_modules/.bin/react-native')
    const preload = path.join(__dirname, 'rn-metro-preload.cjs')
    let cmd, args
    if (fs.existsSync(cli)) {
      cmd = process.execPath
      args = ['-r', preload, cli, 'start', '--port', String(port)]
    } else if (fs.existsSync(bin)) {
      cmd = bin
      args = ['start', '--port', String(port)]
    } else {
      throw new Error(`React Native dependencies are missing in ${abs}; run npm install there`)
    }
    log(`[rn] starting Metro on :${port} in ${abs}`)
    const nodeOpts = process.env.NODE_OPTIONS || ''
    const env = {
      ...process.env,
      SIMUWEB_RN_PROJECT: abs,
      ...(fs.existsSync(cli) ? {} : { NODE_OPTIONS: `${nodeOpts} --require ${preload}`.trim() }),
      CI: '1',
      FORCE_COLOR: '0',
      NODE_ENV: 'development',
      RCT_METRO_PORT: String(port),
    }
    const child = spawn(cmd, args, { cwd: abs, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    metro = child
    metroReady = false
    logTail = []
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.on('exit', (code, signal) => {
      if (metro === child) {
        log(`[rn] Metro exited (${code ?? signal ?? '?'})`)
        metro = null
        metroReady = false
      }
    })
    child.on('error', (e) => {
      capture(Buffer.from(`spawn error: ${e?.message || e}\n`))
      if (metro === child) { metro = null; metroReady = false }
    })
    return child
  }

  async function waitForMetro(timeoutMs = 120000) {
    startMetro()
    const t0 = Date.now()
    let lastErr = ''
    while (Date.now() - t0 < timeoutMs) {
      if (!metro) {
        if (!exists) throw new Error(`no React Native workspace at ${abs}`)
        startMetro()
        if (!metro) throw new Error(`cannot start Metro for ${abs}`)
      }
      try {
        const r = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1500), cache: 'no-store' })
        if (r.ok) {
          if (!metroReady) {
            metroReady = true
            log(`[rn] Metro ready on :${port}`)
          }
          return
        }
        lastErr = `status HTTP ${r.status}`
      } catch (e) {
        lastErr = String(e?.message || e)
      }
      await sleep(250)
    }
    const tail = logTail.join('').slice(-2000)
    throw new Error(`Metro did not become ready on :${port} (${lastErr})${tail ? '\n' + tail : ''}`)
  }

  const hbcCache = new Map()

  function hermesCompile(jsBuf) {
    const key = crypto.createHash('sha1').update(jsBuf).digest('hex')
    const hit = hbcCache.get(key)
    if (hit) return hit
    const hermesc = path.join(abs, 'node_modules/hermes-compiler/hermesc/osx-bin/hermesc')
    if (!fs.existsSync(hermesc)) throw new Error('hermesc not found; run npm install in the workspace')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'simuweb-hbc-'))
    try {
      const inFile = path.join(tmp, 'index.js')
      const outFile = path.join(tmp, 'index.hbc')
      fs.writeFileSync(inFile, jsBuf)
      const t0 = Date.now()
      const res = spawnSync(hermesc, ['-O', '-emit-binary', '-out', outFile, inFile], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      })
      if (res.status !== 0 || !fs.existsSync(outFile)) {
        throw new Error('hermesc failed: ' + String(res.stderr || res.stdout || '').slice(-600))
      }
      const hbc = fs.readFileSync(outFile)
      log(`[rn] hermesc ${jsBuf.length} -> ${hbc.length} bytes in ${Date.now() - t0} ms`)
      hbcCache.set(key, hbc)
      while (hbcCache.size > 4) hbcCache.delete(hbcCache.keys().next().value)
      return hbc
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    }
  }

  async function getBundle() {
    await waitForMetro()
    const dev = process.env.SIMUWEB_RN_DEV === '1'
    const url = `http://127.0.0.1:${port}/index.bundle?platform=ios&dev=${dev}&minify=${!dev}&modulesOnly=false&runModule=true`
    const r = await fetch(url, { signal: AbortSignal.timeout(180000), cache: 'no-store' })
    if (!r.ok) {
      const text = (await r.text().catch(() => '')).slice(0, 1000)
      throw new Error(`Metro bundle HTTP ${r.status}${text ? ': ' + text : ''}`)
    }
    const js = Buffer.from(await r.arrayBuffer())
    if (!js.length) throw new Error('Metro returned an empty bundle')
    // Hermes bytecode avoids re-parsing/compiling the 800 KB production JS
    // bundle on every reload in the emulated guest (kwemu is ~100x slower).
    if (process.env.SIMUWEB_RN_JS === '1') return js
    return hermesCompile(js)
  }

  function sendJson(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj))
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' })
    res.end(body)
  }

  function handleHttp(req, res, u) {
    if (u.pathname === '/live/rn/info') {
      sendJson(res, 200, { name, project: abs, exists, metroPort: port })
      return true
    }
    if (u.pathname === '/live/rn/version') {
      sendJson(res, 200, { version: sourceFingerprint(), name, exists, metroReady })
      return true
    }
    if (u.pathname === '/live/rn/bundle') {
      const version = sourceFingerprint()
      getBundle().then((buf) => {
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'content-length': buf.length,
          'cache-control': 'no-store',
          'x-simuweb-rn-version': version,
        })
        res.end(buf)
      }).catch((e) => {
        sendJson(res, 503, { error: String(e?.message || e), log: logTail.join('').slice(-2000) })
      })
      return true
    }
    return false
  }

  function shutdown() {
    shuttingDown = true
    const child = metro
    metro = null
    metroReady = false
    if (!child || child.exitCode !== null) return
    try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
    const t = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} }
    }, 1500)
    t.unref?.()
  }

  function prewarm() {
    if (!exists) return
    getBundle().catch((e) => log(`[rn] prewarm failed: ${e?.message || e}`))
  }

  return { handleHttp, shutdown, prewarm, sourceFingerprint, getBundle, get project() { return abs }, get name() { return name }, get metroReady() { return metroReady } }
}
