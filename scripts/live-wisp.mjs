// Minimal same-origin Wisp (WebSocket proxy) server for the guest's unkernel
// kwnet device. The browser's wisp backend speaks the Wisp binary protocol
// over /live/wisp; this bridge validates the same-origin WebSocket, then opens
// real TCP/UDP sockets from the local server so guest apps and CLI tools have
// internet access without any host helper other than the local dev server.
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import net from 'node:net'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const TYPE_CONNECT = 1
const TYPE_DATA = 2
const TYPE_CONTINUE = 3
const TYPE_CLOSE = 4
const KIND_TCP = 1
const KIND_UDP = 2
const INITIAL_CREDIT = 1 << 20
const MAX_STREAMS = 512
const MAX_FRAME = 4 * 1024 * 1024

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

function wispPacket(type, id, payload) {
  const head = Buffer.alloc(5)
  head[0] = type
  head.writeUInt32LE(id >>> 0, 1)
  if (!payload || !payload.length) return head
  return Buffer.concat([head, payload])
}

function creditBytes(credit = INITIAL_CREDIT) {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(credit >>> 0, 0)
  return b
}

function reasonForError(err) {
  const code = err?.code
  if (code === 'ECONNREFUSED') return 68
  if (code === 'ETIMEDOUT' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 67
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 66
  if (code === 'EACCES' || code === 'EPERM') return 72
  return 3
}

export function createWispBridge({ log = () => {} } = {}) {
  const conns = new Set()

  function sendPacket(conn, type, id, payload) {
    if (conn.closed || conn.socket.destroyed || !conn.socket.writable) return false
    try {
      return conn.socket.write(wsFrame(2, wispPacket(type, id, payload)))
    } catch {
      return false
    }
  }

  function pauseForSocket(conn, sock) {
    if (!sock || typeof sock.pause !== 'function') return
    sock.pause()
    if (!conn.drainHooked) {
      conn.drainHooked = true
      conn.socket.once('drain', () => {
        conn.drainHooked = false
        for (const st of conn.streams.values()) {
          if (!st.done && st.kind === KIND_TCP) { try { st.sock.resume() } catch {} }
        }
      })
    }
  }

  function finishStream(conn, id, reason, send = true) {
    const s = conn.streams.get(id)
    if (!s || s.done) return
    s.done = true
    conn.streams.delete(id)
    if (send) sendPacket(conn, TYPE_CLOSE, id, Buffer.from([reason & 0xff]))
    try {
      if (s.kind === KIND_TCP) s.sock.destroy()
      else s.sock.close()
    } catch {}
  }

  function closeConnection(conn) {
    if (conn.closed) return
    conn.closed = true
    conns.delete(conn)
    for (const id of [...conn.streams.keys()]) finishStream(conn, id, 0, false)
    try { conn.socket.end() } catch {}
  }

  function openTcp(conn, id, host, port) {
    let connected = false
    let settled = false
    const sock = net.connect({ host, port, allowHalfOpen: true, noDelay: true })
    const stream = {
      kind: KIND_TCP,
      sock,
      done: false,
      write(data) {
        if (this.done) return
        try { sock.write(data) } catch {}
      },
    }
    conn.streams.set(id, stream)
    const timer = setTimeout(() => {
      if (!connected && !settled) {
        settled = true
        finishStream(conn, id, 67)
      }
    }, 20000)
    timer.unref?.()
    sock.on('connect', () => {
      connected = true
      clearTimeout(timer)
      sendPacket(conn, TYPE_CONTINUE, id, creditBytes())
    })
    sock.on('data', (chunk) => {
      if (stream.done) return
      if (!sendPacket(conn, TYPE_DATA, id, chunk)) pauseForSocket(conn, sock)
    })
    sock.on('end', () => { if (!stream.done) finishStream(conn, id, 2) })
    sock.on('close', (hadError) => { if (!stream.done) finishStream(conn, id, hadError ? 3 : 2) })
    sock.on('error', (err) => {
      clearTimeout(timer)
      if (!stream.done) finishStream(conn, id, connected ? 3 : reasonForError(err))
    })
  }

  function openUdp(conn, id, host, port) {
    const sock = dgram.createSocket('udp4')
    let ready = false
    const queue = []
    const stream = {
      kind: KIND_UDP,
      sock,
      done: false,
      write(data) {
        if (this.done) return
        if (!ready) { if (queue.length < 64) queue.push(Buffer.from(data)); return }
        try { sock.send(data) } catch {}
      },
    }
    conn.streams.set(id, stream)
    sock.on('message', (msg) => { if (!stream.done) sendPacket(conn, TYPE_DATA, id, msg) })
    sock.on('error', (err) => { if (!stream.done) finishStream(conn, id, reasonForError(err)) })
    try {
      sock.connect(port, host, () => {
        if (stream.done) return
        ready = true
        sendPacket(conn, TYPE_CONTINUE, id, creditBytes())
        for (const d of queue.splice(0)) { try { sock.send(d) } catch {} }
      })
    } catch (err) {
      finishStream(conn, id, reasonForError(err))
    }
  }

  function handleWispMessage(conn, msg) {
    if (conn.closed || msg.length < 5) return
    const type = msg[0]
    const id = msg.readUInt32LE(1)
    const payload = msg.subarray(5)
    if (type === TYPE_CONNECT) {
      if (conn.streams.size >= MAX_STREAMS) { sendPacket(conn, TYPE_CLOSE, id, Buffer.from([73])); return }
      if (payload.length < 4) { sendPacket(conn, TYPE_CLOSE, id, Buffer.from([65])); return }
      const kind = payload[0]
      const port = payload.readUInt16LE(1)
      const host = payload.subarray(3).toString('utf8')
      if (!host || !port || host.includes('\0')) { sendPacket(conn, TYPE_CLOSE, id, Buffer.from([65])); return }
      if (conn.streams.has(id)) finishStream(conn, id, 0, false)
      if (kind === KIND_TCP) openTcp(conn, id, host, port)
      else if (kind === KIND_UDP) openUdp(conn, id, host, port)
      else sendPacket(conn, TYPE_CLOSE, id, Buffer.from([65]))
      return
    }
    if (type === TYPE_DATA) {
      const s = conn.streams.get(id)
      if (s) s.write(payload)
      return
    }
    if (type === TYPE_CLOSE) {
      finishStream(conn, id, 0, false)
    }
  }

  function handleUpgrade(req, socket, head) {
    let u
    try { u = new URL(req.url || '/', 'http://x') } catch { return false }
    if (u.pathname !== '/live/wisp') return false
    const origin = req.headers.origin
    if (origin) {
      try {
        const ou = new URL(origin)
        if (ou.host !== req.headers.host || (ou.protocol !== 'http:' && ou.protocol !== 'https:')) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return true
        }
      } catch {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return true
      }
    }
    const key = req.headers['sec-websocket-key']
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return true
    }
    const accept = sha1Base64(String(key) + WS_GUID)
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'))
    if (head?.length) socket.unshift(head)

    const conn = { socket, streams: new Map(), closed: false, buf: Buffer.alloc(0), fragOpcode: 0, fragParts: [] }
    conns.add(conn)
    sendPacket(conn, TYPE_CONTINUE, 0, creditBytes())

    const handleFrame = (opcode, payload) => {
      if (opcode === 8) { closeConnection(conn); return }
      if (opcode === 9) { try { socket.write(wsFrame(10, payload)) } catch {}; return }
      if (opcode === 10) return
      if (opcode === 1 || opcode === 2) handleWispMessage(conn, payload)
    }
    const onData = (chunk) => {
      conn.buf = conn.buf.length ? Buffer.concat([conn.buf, chunk]) : chunk
      for (;;) {
        if (conn.buf.length < 2) return
        const b0 = conn.buf[0], b1 = conn.buf[1]
        const fin = !!(b0 & 0x80)
        const opcode = b0 & 0x0f
        const masked = !!(b1 & 0x80)
        let len = b1 & 0x7f
        let off = 2
        if (len === 126) {
          if (conn.buf.length < 4) return
          len = conn.buf.readUInt16BE(2)
          off = 4
        } else if (len === 127) {
          if (conn.buf.length < 10) return
          const big = conn.buf.readBigUInt64BE(2)
          if (big > BigInt(MAX_FRAME)) { closeConnection(conn); return }
          len = Number(big)
          off = 10
        }
        if (len > MAX_FRAME) { closeConnection(conn); return }
        let mask
        if (masked) {
          if (conn.buf.length < off + 4) return
          mask = conn.buf.subarray(off, off + 4)
          off += 4
        }
        if (conn.buf.length < off + len) return
        const payload = Buffer.from(conn.buf.subarray(off, off + len))
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        conn.buf = conn.buf.subarray(off + len)
        if (opcode === 0) {
          if (!conn.fragOpcode) continue
          conn.fragParts.push(payload)
          if (fin) {
            const whole = Buffer.concat(conn.fragParts)
            const op = conn.fragOpcode
            conn.fragOpcode = 0
            conn.fragParts = []
            handleFrame(op, whole)
          }
        } else if (!fin) {
          conn.fragOpcode = opcode
          conn.fragParts = [payload]
        } else {
          handleFrame(opcode, payload)
        }
        if (conn.closed) return
      }
    }
    socket.on('data', onData)
    socket.on('error', () => closeConnection(conn))
    socket.on('close', () => closeConnection(conn))
    return true
  }

  function close() {
    for (const conn of [...conns]) closeConnection(conn)
  }

  return { handleUpgrade, close, get connections() { return conns.size } }
}
