// Host-side bridge for the classic in-tab host terminal (`?setup=0`) and `simuweb run/build` helper.
//
// Everything here is local-only: the page opens a same-origin WebSocket to
// /live/terminal, the server relays it to a real pty running a shell on this
// Mac (so xcodebuild and the rest of the local toolchain are available), and
// /live/run-app lets the `simuweb` CLI tell one browser tab to deploy and
// launch a freshly built .app. No native helper participates in guest GPU
// acceleration; this is build-tool plumbing for the local developer.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

function sha1Base64(text) {
  return crypto.createHash('sha1').update(text).digest('base64')
}

function wsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || [])
  const len = data.length
  let head
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    head = Buffer.alloc(4)
    head[0] = 0x80 | opcode
    head[1] = 126
    head.writeUInt16BE(len, 2)
  } else {
    head = Buffer.alloc(10)
    head[0] = 0x80 | opcode
    head[1] = 127
    head.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([head, data])
}

function relayFrame(kind, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const out = Buffer.alloc(5 + data.length)
  out[0] = kind.charCodeAt(0)
  out.writeUInt32BE(data.length, 1)
  data.copy(out, 5)
  return out
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, Number.isFinite(n) ? Math.trunc(n) : lo))
}

export function createHostBridge({ root = ROOT, port, listAppFiles, serveFile, log = () => {}, workspaceDir = null }) {
  const relayScript = path.join(root, 'scripts/pty-relay.py')
  const cliDir = path.join(root, 'scripts/bin')
  const tabs = new Map() // tab id -> Set<ServerResponse>
  let lastTab = null
  const hostApps = new Map() // opaque id -> { dir, name, bundleId, createdAt }
  const sessions = new Set()
  const maxAppBytes = 256 << 20

  function localOriginOk(origin) {
    if (!origin) return true
    try {
      const u = new URL(origin)
      return (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]' || u.hostname === '::1') && Number(u.port || 80) === Number(port)
    } catch {
      return false
    }
  }

  function readJson(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      req.on('data', (chunk) => {
        total += chunk.length
        if (total > limit) { reject(new Error('request body too large')); req.destroy(); return }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
        catch (e) { reject(new Error('invalid JSON: ' + e.message)) }
      })
      req.on('error', reject)
    })
  }

  function sendJson(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj))
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' })
    res.end(body)
  }

  function sendTabEvent(tab, event, data) {
    const set = tabs.get(tab)
    if (!set) return 0
    let n = 0
    for (const res of set) {
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        n++
      } catch {}
    }
    return n
  }

  function appMetadata(dir) {
    const abs = path.resolve(dir)
    let st
    try { st = fs.statSync(abs) } catch { throw new Error(`no such app bundle: ${dir}`) }
    if (!st.isDirectory()) throw new Error(`not a directory: ${dir}`)
    const infoFile = path.join(abs, 'Info.plist')
    if (!fs.existsSync(infoFile)) throw new Error(`${abs} has no Info.plist`)
    let plist = {}
    try {
      const out = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', infoFile], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
      if (out.status === 0) plist = JSON.parse(out.stdout || '{}')
    } catch {}
    const base = path.basename(abs).replace(/\.app$/i, '')
    const name = String(plist.CFBundleDisplayName || plist.CFBundleName || base || 'App')
    const bundleId = typeof plist.CFBundleIdentifier === 'string' ? plist.CFBundleIdentifier : ''
    return { dir: abs, name, bundleId }
  }

  function handleRunEvents(req, res, u) {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'GET required' }); return }
    const tab = String(u.searchParams.get('tab') || '').slice(0, 128)
    if (!tab) { sendJson(res, 400, { error: 'tab is required' }); return }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('event: hello\ndata: {"ok":true}\n\n')
    let set = tabs.get(tab)
    if (!set) tabs.set(tab, set = new Set())
    set.add(res)
    lastTab = tab
    log(`[bridge] tab ${tab.slice(0, 8)}… connected (${set.size})`)
    const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 15000)
    const drop = () => {
      clearInterval(ping)
      set.delete(res)
      if (!set.size) tabs.delete(tab)
      log(`[bridge] tab ${tab.slice(0, 8)}… disconnected (${set.size})`)
    }
    req.on('close', drop)
    res.on('error', drop)
  }

  async function handleRunApp(req, res) {
    try {
      if (req.headers.origin && !localOriginOk(req.headers.origin)) throw new Error('forbidden origin')
      const body = await readJson(req)
      if (typeof body.path !== 'string' || !body.path.trim()) throw new Error('path is required')
      const tab = String(body.tab || '').slice(0, 128) || lastTab || ''
      if (!tab || !tabs.has(tab)) throw new Error('no live SimuWeb tab is connected (open live.html first)')
      const info = appMetadata(body.path)
      const files = listAppFiles(info.dir)
      if (!files.length) throw new Error('app bundle is empty')
      const total = files.reduce((n, f) => n + (f.size || 0), 0)
      if (total > maxAppBytes) throw new Error(`app bundle is larger than 256 MiB (${(total / 1048576).toFixed(1)} MiB)`)
      const id = crypto.randomBytes(12).toString('hex')
      const record = { ...info, createdAt: Date.now() }
      hostApps.set(id, record)
      while (hostApps.size > 32) hostApps.delete(hostApps.keys().next().value)
      const sent = sendTabEvent(tab, 'run', { id, name: info.name, bundleId: info.bundleId, files: files.length })
      if (!sent) throw new Error('tab disconnected before it could receive the app')
      log(`[bridge] run ${info.name} (${files.length} files, ${(total / 1024).toFixed(0)} KiB) -> tab ${tab.slice(0, 8)}…`)
      sendJson(res, 200, { ok: true, tab, id, appName: info.name, bundleId: info.bundleId, files: files.length, bytes: total })
    } catch (e) {
      sendJson(res, 400, { error: String(e?.message || e) })
    }
  }

  function hostAppFile(id, rel) {
    const rec = hostApps.get(String(id || ''))
    if (!rec) return null
    const relSafe = String(rel || '')
    if (!relSafe || relSafe.includes('\0')) return null
    const file = path.resolve(rec.dir, relSafe)
    if (!file.startsWith(rec.dir + path.sep)) return null
    try {
      const st = fs.statSync(file)
      return st.isFile() ? file : null
    } catch {
      return null
    }
  }

  function handleHttp(req, res, u) {
    if (u.pathname === '/live/run-events') { handleRunEvents(req, res, u); return true }
    if (u.pathname === '/live/run-app' && req.method === 'POST') {
      handleRunApp(req, res).catch((e) => sendJson(res, 500, { error: String(e?.message || e) }))
      return true
    }
    if (u.pathname === '/live/host-app-manifest') {
      const id = u.searchParams.get('id') || ''
      const rec = hostApps.get(id)
      if (!rec) { sendJson(res, 404, { error: 'unknown host app' }); return true }
      try {
        const files = listAppFiles(rec.dir)
        sendJson(res, 200, {
          id,
          appName: rec.name,
          bundleId: rec.bundleId,
          files: files.map((f) => ({ path: f.path, size: f.size })),
        })
      } catch (e) {
        sendJson(res, 500, { error: String(e?.message || e) })
      }
      return true
    }
    if (u.pathname === '/live/host-app-file') {
      const file = hostAppFile(u.searchParams.get('id') || '', u.searchParams.get('path') || '')
      if (!file) { res.writeHead(404); res.end('no such host app file'); return true }
      serveFile(req, res, file, { noStore: true }).catch((e) => {
        if (!res.headersSent) res.writeHead(500)
        res.end(String(e?.message || e))
      })
      return true
    }
    return false
  }

  function upgradeTerminal(req, socket, head) {
    let u
    try { u = new URL(req.url || '/', 'http://x') } catch { socket.destroy(); return true }
    if (u.pathname !== '/live/terminal') return false
    if (!localOriginOk(req.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return true
    }
    const key = req.headers['sec-websocket-key']
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return true
    }
    const tab = String(u.searchParams.get('tab') || '').slice(0, 128)
    const cols = clamp(Number(u.searchParams.get('cols')), 20, 400)
    const rows = clamp(Number(u.searchParams.get('rows')), 5, 200)
    let cwd = root
    if (u.searchParams.get('cwd') === 'workspace' && workspaceDir && fs.existsSync(workspaceDir)) cwd = workspaceDir
    const accept = sha1Base64(String(key) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'))
    if (head?.length) socket.unshift(head)
    startTerminalSession(socket, { tab, cols, rows, cwd })
    return true
  }

  function startTerminalSession(socket, { tab, cols, rows, cwd = root }) {
    const python = process.env.SIMUWEB_PYTHON || '/usr/bin/python3'
    const env = {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      SIMUWEB_TAB: tab,
      SIMUWEB_SERVER: `http://127.0.0.1:${port}`,
      SIMUWEB_ROOT: root,
      SIMUWEB_PROJECT: cwd,
      PATH: `${cliDir}:${process.env.PATH || ''}`,
    }
    let child
    try {
      child = spawn(python, [relayScript, String(rows), String(cols)], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (e) {
      try { socket.write(wsFrame(2, Buffer.from(`\r\n[terminal] spawn failed: ${e?.message || e}\r\n`))) } catch {}
      try { socket.end() } catch {}
      return
    }
    const session = { socket, child, closed: false, tabs: new Set([tab]) }
    sessions.add(session)
    lastTab = lastTab || tab || null
    log(`[bridge] terminal ${tab ? 'tab ' + tab.slice(0, 8) + '… ' : ''}pid=${child.pid} ${cols}x${rows} cwd=${cwd}`)

    const sendRaw = (buf) => {
      if (session.closed || !socket.writable) return false
      try {
        const ok = socket.write(wsFrame(2, buf))
        if (!ok) { child.stdout.pause(); socket.once('drain', () => { if (!session.closed) child.stdout.resume() }) }
        return true
      } catch {
        return false
      }
    }
    const sendText = (text) => {
      if (session.closed || !socket.writable) return
      try { socket.write(wsFrame(1, Buffer.from(text))) } catch {}
    }
    const closeSession = () => {
      if (session.closed) return
      session.closed = true
      sessions.delete(session)
      try { child.stdin.write(relayFrame('c')) } catch {}
      try { child.stdin.end() } catch {}
      // Let the relay tear down the shell's process group, then make sure
      // neither process survives a stuck pty.
      const t1 = setTimeout(() => { try { child.kill('SIGTERM') } catch {} }, 300)
      const t2 = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 1200)
      t1.unref?.()
      t2.unref?.()
      try { socket.end() } catch {}
    }
    child.stdout.on('data', (chunk) => sendRaw(chunk))
    child.stderr.on('data', (chunk) => sendRaw(chunk))
    child.on('exit', (code, signal) => {
      if (!session.closed) {
        const msg = `\r\n\x1b[33m[terminal exited${code != null ? ' ' + code : signal ? ' ' + signal : ''}]\x1b[0m\r\n`
        sendRaw(Buffer.from(msg))
      }
      if (!session.closed) {
        session.closed = true
        sessions.delete(session)
        try { socket.write(wsFrame(8, Buffer.alloc(0))) } catch {}
        try { socket.end() } catch {}
      }
    })
    child.on('error', (e) => {
      sendRaw(Buffer.from(`\r\n[terminal] relay error: ${e?.message || e}\r\n`))
      closeSession()
    })

    let buf = Buffer.alloc(0)
    let fragOpcode = 0
    let fragParts = []
    const writeInput = (bufData) => {
      if (session.closed || !child.stdin.writable) return
      try { child.stdin.write(relayFrame('i', bufData)) } catch {}
    }
    const writeResize = (c, r) => {
      if (session.closed || !child.stdin.writable) return
      const payload = Buffer.alloc(4)
      payload.writeUInt16BE(clamp(r, 5, 200), 0)
      payload.writeUInt16BE(clamp(c, 20, 400), 2)
      try { child.stdin.write(relayFrame('r', payload)) } catch {}
    }
    const handleMessage = (opcode, payload) => {
      if (opcode === 8) { closeSession(); return }
      if (opcode === 9) { try { socket.write(wsFrame(10, payload)) } catch {}; return }
      if (opcode === 10) return
      if (opcode === 2) { writeInput(payload); return }
      if (opcode === 1) {
        try {
          const msg = JSON.parse(payload.toString('utf8'))
          if (msg?.type === 'resize') writeResize(Number(msg.cols), Number(msg.rows))
          else if (msg?.type === 'input' && typeof msg.data === 'string') writeInput(Buffer.from(msg.data))
        } catch {}
      }
    }
    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      for (;;) {
        if (buf.length < 2) return
        const b0 = buf[0], b1 = buf[1]
        const fin = !!(b0 & 0x80)
        const opcode = b0 & 0x0f
        const masked = !!(b1 & 0x80)
        let len = b1 & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          const big = buf.readBigUInt64BE(2)
          if (big > 0x1000000n) { closeSession(); return }
          len = Number(big)
          off = 10
        }
        if (masked) {
          if (buf.length < off + 4) return
          var mask = buf.subarray(off, off + 4)
          off += 4
        }
        if (buf.length < off + len) return
        const payload = Buffer.from(buf.subarray(off, off + len))
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        buf = buf.subarray(off + len)
        if (opcode === 0) {
          if (!fragOpcode) continue
          fragParts.push(payload)
          if (fin) {
            const whole = Buffer.concat(fragParts)
            const op = fragOpcode
            fragOpcode = 0
            fragParts = []
            handleMessage(op, whole)
          }
        } else if (!fin) {
          fragOpcode = opcode
          fragParts = [payload]
        } else {
          handleMessage(opcode, payload)
        }
        if (session.closed) return
      }
    }
    socket.on('data', onData)
    socket.on('error', closeSession)
    socket.on('close', closeSession)
  }

  function attachUpgrade(server, fallback = null) {
    server.on('upgrade', (req, socket, head) => {
      if (upgradeTerminal(req, socket, head)) return
      if (fallback) fallback(req, socket, head)
      else socket.destroy()
    })
  }

  function shutdown() {
    for (const session of [...sessions]) {
      try { session.child.kill('SIGTERM') } catch {}
      try { session.socket.end() } catch {}
    }
    for (const set of tabs.values()) for (const res of set) { try { res.end() } catch {} }
    tabs.clear()
  }

  return { handleHttp, attachUpgrade, shutdown, get lastTab() { return lastTab } }
}
