/* global self, fetch, Atomics */
// SimuWeb TinyARM workspace bridge: exposes the host workspace tree (served by
// the local browser server's /fs/* endpoints) as a synchronous WASI filesystem
// to TinyARM's 9p server. Microterm's worker mounts this through its SAB-based
// workspace RPC; this file is a small HTTP-backed port of Microterm's OPFS
// workspace-fs-worker for SimuWeb's host-tree workflow.
//
// Wire protocol (shared with microterm-worker.js):
//   control Int32Array(8):
//     0 REQ_SEQ, 1 ACK_SEQ, 2 OP, 3 REQ_JSON_LEN, 4 REQ_DATA_LEN,
//     5 RESP_STATUS, 6 RESP_JSON_LEN, 7 RESP_DATA_LEN
//   json    Uint8Array(128 KiB)
//   data    Uint8Array(4 MiB)
//   syncPort MessagePort: VM worker posts {type:'workspace:sync:req', seq}.

const CONTROL_WORDS = 8;
const JSON_BYTES = 128 * 1024;
const DATA_BYTES = 4 * 1024 * 1024;

const SYNC_REQ_SEQ = 0;
const SYNC_ACK_SEQ = 1;
const SYNC_OP = 2;
const SYNC_REQ_JSON_LEN = 3;
const SYNC_REQ_DATA_LEN = 4;
const SYNC_RESP_STATUS = 5;
const SYNC_RESP_JSON_LEN = 6;
const SYNC_RESP_DATA_LEN = 7;

const WsOp = {
  PathOpen: 10,
  PathCreateDirectory: 11,
  PathFilestatGet: 12,
  PathFilestatSetTimes: 13,
  PathUnlinkFile: 14,
  PathRemoveDirectory: 15,
  PathRename: 16,
  PathReadlink: 17,
  PathSymlink: 18,
  FdRead: 30,
  FdPread: 31,
  FdWrite: 32,
  FdPwrite: 33,
  FdSeek: 34,
  FdTell: 35,
  FdClose: 36,
  FdSync: 37,
  FdFilestatGet: 38,
  FdFilestatSetSize: 39,
  FdFilestatSetTimes: 40,
  FdFdstatGet: 41,
  FdReaddirSingle: 42,
  FdAllocate: 43,
};

const E = {
  SUCCESS: 0,
  ACCES: 2,
  BADF: 8,
  BUSY: 10,
  EXIST: 20,
  INVAL: 28,
  IO: 29,
  ISDIR: 31,
  LOOP: 32,
  NOENT: 44,
  NOMEM: 48,
  NOSPC: 51,
  NOTDIR: 54,
  NOTEMPTY: 55,
  NOTSUP: 58,
  PERM: 63,
  ROFS: 69,
  TIMEDOUT: 73,
};

const FT = {
  UNKNOWN: 0,
  BLOCK_DEVICE: 1,
  CHARACTER_DEVICE: 2,
  DIRECTORY: 3,
  REGULAR_FILE: 4,
  SOCKET_DGRAM: 5,
  SOCKET_STREAM: 6,
  SYMBOLIC_LINK: 7,
};

const OFLAGS_CREAT = 1;
const OFLAGS_DIRECTORY = 2;
const OFLAGS_EXCL = 4;
const OFLAGS_TRUNC = 8;
const FDFLAGS_APPEND = 1;
const LOOKUPFLAGS_SYMLINK_FOLLOW = 1;
const FSTFLAGS_ATIM = 1;
const FSTFLAGS_ATIM_NOW = 2;
const FSTFLAGS_MTIM = 4;
const FSTFLAGS_MTIM_NOW = 8;
const WHENCE_SET = 0;
const WHENCE_CUR = 1;
const WHENCE_END = 2;

const ROOT_FD = 1;
const FIRST_DYNAMIC_FD = 16;
const SYMLINK_MAX_DEPTH = 40;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let syncControl = null;
let syncJson = null;
let syncData = null;
let syncPort = null;

let nextFd = FIRST_DYNAMIC_FD;
const fdTable = new Map();
fdTable.set(ROOT_FD, {kind: 'dir', path: ''});

let listGeneration = 0;
const listCache = new Map(); // rel directory path -> { gen, rows }

self.onmessage = event => {
  const message = event.data;
  if (!message || typeof message !== 'object') return;
  if (message.type === 'workspace-fs:init') {
    handleInit(message);
    return;
  }
  if (message.type === 'workspace:req') {
    void handleAsyncRequest(message);
  }
};

function handleInit(message) {
  if (message.version !== 1) {
    postDebug('error', 'init:version-mismatch', {expected: 1, got: message.version});
    return;
  }
  syncControl = new Int32Array(message.control);
  syncJson = new Uint8Array(message.json);
  syncData = new Uint8Array(message.data);
  if (syncControl.length < CONTROL_WORDS) {
    postDebug('error', 'init:bad-control-size', {words: syncControl.length});
    return;
  }
  syncPort = message.syncPort;
  let pending = Promise.resolve();
  syncPort.onmessage = ev => {
    const payload = ev.data;
    if (!payload || payload.type !== 'workspace:sync:req') return;
    // Serialize requests: the shared SAB is a single request slot.
    pending = pending
      .then(() => handleSyncKick(payload.seq))
      .catch(err => postDebug('error', 'sync:queue-error', {error: errorMessage(err)}));
  };
  syncPort.start();
  postDebug('info', 'init:ready', {mount: '/workspace', backend: 'http'});
}

function postDebug(level, event, details) {
  self.postMessage({type: 'workspace:debug', level, event, details: details || {}});
}

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

function errnoFromError(error) {
  const code = error && (error.code || error.status) ? String(error.code || error.status) : '';
  switch (code) {
    case 'ENOENT': return E.NOENT;
    case 'EEXIST': return E.EXIST;
    case 'EISDIR': return E.ISDIR;
    case 'ENOTDIR': return E.NOTDIR;
    case 'ENOTEMPTY': return E.NOTEMPTY;
    case 'EINVAL': return E.INVAL;
    case 'EACCES': return E.ACCES;
    case 'EPERM': return E.PERM;
    case 'ELOOP': return E.LOOP;
    case 'ENOSPC': return E.NOSPC;
    case 'EROFS': return E.ROFS;
    case 'ENOSYS': return E.NOTSUP;
    case 'ENOTSUP': return E.NOTSUP;
    case 'EBUSY': return E.BUSY;
    case 'ENOMEM': return E.NOMEM;
    default: return E.IO;
  }
}

function fail(status, error) {
  return {status, json: error ? {error} : {}};
}

function ok(json) {
  return json === undefined ? {status: E.SUCCESS} : {status: E.SUCCESS, json};
}

function asNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function asBigInt(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && v.length > 0) {
    try { return BigInt(v); } catch { return 0n; }
  }
  return 0n;
}

function asString(v) {
  return v === undefined || v === null ? '' : String(v);
}

async function handleSyncKick(expectedSeq) {
  if (!syncControl || !syncJson || !syncData) return;
  const reqSeq = Atomics.load(syncControl, SYNC_REQ_SEQ);
  const ackSeq = Atomics.load(syncControl, SYNC_ACK_SEQ);
  if (reqSeq === ackSeq || reqSeq !== expectedSeq) {
    // A newer request superseded this kick; make sure nobody waits forever.
    if (reqSeq !== ackSeq) {
      Atomics.store(syncControl, SYNC_ACK_SEQ, reqSeq);
      Atomics.notify(syncControl, SYNC_ACK_SEQ, 1);
    }
    return;
  }

  let response;
  try {
    response = await dispatchSyncRequest();
  } catch (error) {
    response = {
      status: errnoFromError(error),
      json: {error: errorMessage(error)},
    };
  }
  if (response.status !== E.SUCCESS) {
    postDebug('debug', 'sync-op-failed', {
      op: Atomics.load(syncControl, SYNC_OP),
      status: response.status,
      json: response.json || {},
    });
  }

  let status = response.status;
  let jsonLen = 0;
  let dataLen = 0;

  if (response.json) {
    const bytes = textEncoder.encode(JSON.stringify(response.json));
    if (bytes.byteLength > syncJson.byteLength) {
      status = E.NOSPC;
    } else {
      syncJson.fill(0);
      syncJson.set(bytes, 0);
      jsonLen = bytes.byteLength;
    }
  } else {
    syncJson.fill(0);
  }

  if (response.data && response.data.byteLength > 0) {
    if (response.data.byteLength > syncData.byteLength) {
      status = E.NOSPC;
      dataLen = 0;
      syncData.fill(0);
    } else {
      syncData.fill(0);
      syncData.set(response.data, 0);
      dataLen = response.data.byteLength;
    }
  } else {
    syncData.fill(0);
  }

  Atomics.store(syncControl, SYNC_RESP_STATUS, status);
  Atomics.store(syncControl, SYNC_RESP_JSON_LEN, jsonLen);
  Atomics.store(syncControl, SYNC_RESP_DATA_LEN, dataLen);
  Atomics.store(syncControl, SYNC_ACK_SEQ, reqSeq);
  Atomics.notify(syncControl, SYNC_ACK_SEQ, 1);
}

async function dispatchSyncRequest() {
  if (!syncControl || !syncJson || !syncData) {
    return fail(E.IO, 'sync channel is not initialized');
  }
  const op = Atomics.load(syncControl, SYNC_OP);
  const reqJsonLen = Atomics.load(syncControl, SYNC_REQ_JSON_LEN);
  const reqDataLen = Atomics.load(syncControl, SYNC_REQ_DATA_LEN);
  if (reqJsonLen < 0 || reqJsonLen > syncJson.byteLength || reqDataLen < 0 || reqDataLen > syncData.byteLength) {
    return fail(E.INVAL, 'invalid request lengths');
  }
  const reqJson = reqJsonLen > 0
    ? JSON.parse(textDecoder.decode(syncJson.slice(0, reqJsonLen)))
    : {};
  const reqData = reqDataLen > 0 ? syncData.slice(0, reqDataLen) : new Uint8Array(0);

  switch (op) {
    case WsOp.PathOpen: return pathOpen(reqJson);
    case WsOp.PathCreateDirectory: return pathCreateDirectory(reqJson);
    case WsOp.PathFilestatGet: return pathFilestatGet(reqJson);
    case WsOp.PathFilestatSetTimes: return pathFilestatSetTimes(reqJson);
    case WsOp.PathUnlinkFile: return pathUnlinkFile(reqJson);
    case WsOp.PathRemoveDirectory: return pathRemoveDirectory(reqJson);
    case WsOp.PathRename: return pathRename(reqJson);
    case WsOp.PathReadlink: return pathReadlink(reqJson);
    case WsOp.PathSymlink: return pathSymlink(reqJson);
    case WsOp.FdRead: return fdRead(reqJson);
    case WsOp.FdPread: return fdPread(reqJson);
    case WsOp.FdWrite: return fdWrite(reqJson, reqData);
    case WsOp.FdPwrite: return fdPwrite(reqJson, reqData);
    case WsOp.FdSeek: return fdSeek(reqJson);
    case WsOp.FdTell: return fdTell(reqJson);
    case WsOp.FdClose: return fdClose(reqJson);
    case WsOp.FdSync: return fdSync(reqJson);
    case WsOp.FdFilestatGet: return fdFilestatGet(reqJson);
    case WsOp.FdFilestatSetSize: return fdFilestatSetSize(reqJson);
    case WsOp.FdFilestatSetTimes: return fdFilestatSetTimes(reqJson);
    case WsOp.FdFdstatGet: return fdFdstatGet(reqJson);
    case WsOp.FdReaddirSingle: return fdReaddirSingle(reqJson);
    case WsOp.FdAllocate: return fdAllocate(reqJson);
    default: return fail(E.NOTSUP, `unsupported op ${op}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers to the SimuWeb local server's /fs/* workspace tree
// ---------------------------------------------------------------------------

function encodePath(rel) {
  return encodeURIComponent('/' + rel);
}

async function fetchJson(url, options) {
  const res = await fetch(url, {cache: 'no-store', ...options});
  let data = null;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('json')) {
    try { data = await res.json(); } catch { data = null; }
  }
  if (!res.ok) {
    const code = data && data.error ? String(data.error) : `EIO`;
    throw Object.assign(new Error(code), {code, detail: data && data.detail});
  }
  if (data && data.error) {
    throw Object.assign(new Error(String(data.error)), {code: String(data.error), detail: data.detail});
  }
  return data;
}

// Guest housekeeping directories created by Microterm's microterm-ctl and
// TinyARM's workspace share (PATH=/workspace/bin, npm/uv caches, 9p metadata).
// Keep them in memory so attaching a real project as /workspace does not
// litter the host repository with untracked empty directories.
const VIRTUAL_ROOTS = new Set(['bin', '.npm', '.uv', '.tinyarm-9p-meta']);
const virtualDirs = new Set(['bin', '.npm', '.uv', '.uv/cache']);
const virtualFiles = new Map();
let virtualInoSeq = 0x70000000;

function virtualRoot(rel) {
  if (!rel) return null;
  const first = rel.split('/')[0];
  return VIRTUAL_ROOTS.has(first) ? first : null;
}

function isVirtualPath(rel) {
  return virtualRoot(rel) !== null;
}

function parentOf(rel) {
  const i = rel.lastIndexOf('/');
  return i < 0 ? '' : rel.slice(0, i);
}

function virtualDirStat(rel) {
  if (!virtualDirs.has(rel)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
  return {type: 'dir', size: 4096, mode: 0o755, ino: 0x71000000 + rel.length, dev: 1, nlink: 2, mtimeMs: Date.now()};
}

function virtualFileStat(rel) {
  const f = virtualFiles.get(rel);
  if (!f) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
  return {type: 'file', size: f.data.byteLength, mode: f.mode, ino: f.ino, dev: 1, nlink: 1, mtimeMs: f.mtimeMs};
}

function virtualPost(action, rel, query, body) {
  const normTarget = (raw) => asString(raw).replace(/^\/+/, '');
  if (action === 'mkdir') {
    if (virtualDirs.has(rel) || virtualFiles.has(rel)) throw Object.assign(new Error('EEXIST'), {code: 'EEXIST'});
    if (isVirtualPath(parentOf(rel)) && !virtualDirs.has(parentOf(rel))) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    virtualDirs.add(rel);
    return virtualDirStat(rel);
  }
  if (action === 'create') {
    if (virtualFiles.has(rel) || virtualDirs.has(rel)) throw Object.assign(new Error('EEXIST'), {code: 'EEXIST'});
    if (isVirtualPath(parentOf(rel)) && !virtualDirs.has(parentOf(rel))) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    virtualFiles.set(rel, {data: new Uint8Array(0), mode: 0o644, ino: virtualInoSeq++, mtimeMs: Date.now()});
    return virtualFileStat(rel);
  }
  if (action === 'write') {
    const f = virtualFiles.get(rel);
    if (!f) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body || 0);
    const truncate = String(query.truncate || '0') === '1';
    const offset = Math.max(0, Number(query.offset || 0));
    let data = f.data;
    if (truncate) data = new Uint8Array(0);
    const need = offset + bytes.byteLength;
    if (need > data.byteLength) {
      const grown = new Uint8Array(need);
      grown.set(data, 0);
      data = grown;
    }
    data.set(bytes, offset);
    f.data = data;
    f.mtimeMs = Date.now();
    return virtualFileStat(rel);
  }
  if (action === 'setattr') {
    const attr = body ? JSON.parse(new TextDecoder().decode(body)) : {};
    if (virtualDirs.has(rel)) return virtualDirStat(rel);
    const f = virtualFiles.get(rel);
    if (!f) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    if (attr.mode !== undefined) f.mode = attr.mode & 0o7777;
    if (attr.size !== undefined) {
      const size = Math.max(0, Number(attr.size) || 0);
      const next = new Uint8Array(size);
      next.set(f.data.subarray(0, Math.min(size, f.data.byteLength)), 0);
      f.data = next;
    }
    if (attr.mtimeMs !== undefined) f.mtimeMs = attr.mtimeMs;
    return virtualFileStat(rel);
  }
  if (action === 'remove') {
    if (String(query.dir || '0') === '1') {
      if (!virtualDirs.has(rel)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
      for (const p of virtualDirs) if (p !== rel && p.startsWith(rel + '/')) throw Object.assign(new Error('ENOTEMPTY'), {code: 'ENOTEMPTY'});
      for (const p of virtualFiles.keys()) if (p.startsWith(rel + '/')) throw Object.assign(new Error('ENOTEMPTY'), {code: 'ENOTEMPTY'});
      virtualDirs.delete(rel);
      return {ok: true};
    }
    if (virtualDirs.has(rel)) throw Object.assign(new Error('EISDIR'), {code: 'EISDIR'});
    if (!virtualFiles.delete(rel)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    return {ok: true};
  }
  if (action === 'rename') {
    const to = normTarget(query.to);
    if (isVirtualPath(rel) !== isVirtualPath(to)) throw Object.assign(new Error('EXDEV'), {code: 'EXDEV'});
    if (virtualFiles.has(rel)) {
      const f = virtualFiles.get(rel);
      virtualFiles.delete(rel);
      virtualFiles.set(to, f);
      return virtualFileStat(to);
    }
    if (virtualDirs.has(rel)) {
      for (const p of [...virtualDirs]) if (p === rel || p.startsWith(rel + '/')) {
        virtualDirs.delete(p);
        virtualDirs.add(to + p.slice(rel.length));
      }
      for (const [p, f] of [...virtualFiles]) if (p.startsWith(rel + '/')) {
        virtualFiles.delete(p);
        virtualFiles.set(to + p.slice(rel.length), f);
      }
      return virtualDirStat(to);
    }
    throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
  }
  throw Object.assign(new Error('ENOTSUP'), {code: 'ENOTSUP'});
}

async function statRaw(rel) {
  if (isVirtualPath(rel)) return virtualFiles.has(rel) ? virtualFileStat(rel) : virtualDirStat(rel);
  return fetchJson(`/fs/stat?root=workspace&path=${encodePath(rel)}`);
}

async function listRaw(rel) {
  if (isVirtualPath(rel)) {
    if (!virtualDirs.has(rel)) throw Object.assign(new Error('ENOTDIR'), {code: 'ENOTDIR'});
    const entries = [];
    const seen = new Set();
    const add = (p, type, size) => {
      if (parentOf(p) !== rel || seen.has(p)) return;
      seen.add(p);
      entries.push({name: p.slice(rel.length + 1), type, ino: 0x71000000 + p.length, size: size || 0, mtimeMs: Date.now()});
    };
    for (const d of virtualDirs) add(d, 'dir', 4096);
    for (const [p, f] of virtualFiles) add(p, 'file', f.data.byteLength);
    return {entries};
  }
  return fetchJson(`/fs/list?root=workspace&path=${encodePath(rel)}`);
}

async function readRaw(rel, offset, length) {
  if (isVirtualPath(rel)) {
    const f = virtualFiles.get(rel);
    if (!f) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    return f.data.slice(offset, offset + length);
  }
  const res = await fetch(
    `/fs/read?root=workspace&path=${encodePath(rel)}&offset=${Math.max(0, Math.trunc(offset))}&length=${Math.max(0, Math.trunc(length))}`,
    {cache: 'no-store'},
  );
  if (!res.ok) {
    const code = res.status === 404 ? 'ENOENT' : res.status === 403 ? 'EACCES' : 'EIO';
    throw Object.assign(new Error(code), {code, status: res.status});
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function postWorkspace(action, rel, {query = {}, body = null, headers = {}} = {}) {
  if (isVirtualPath(rel)) return virtualPost(action, rel, query, body);
  const params = new URLSearchParams({root: 'workspace', path: '/' + rel, ...query});
  const init = {method: 'POST', cache: 'no-store', headers: {...headers}};
  if (body !== null) init.body = body;
  return fetchJson(`/fs/${action}?${params.toString()}`, init);
}

// ---------------------------------------------------------------------------
// Path handling / symlink resolution
// ---------------------------------------------------------------------------

function normalizePathParts(baseRel, rawPath) {
  const raw = asString(rawPath).replace(/\\/g, '/');
  const base = baseRel ? baseRel.split('/') : [];
  const parts = raw.startsWith('/') ? [] : [...base];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg.includes('\0')) throw Object.assign(new Error('invalid path'), {code: 'EINVAL'});
    if (seg === '..') {
      if (!parts.length) throw Object.assign(new Error('path escapes workspace'), {code: 'EINVAL'});
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts;
}

async function pathKind(rel) {
  if (!rel) return 'dir';
  const a = await statRaw(rel);
  if (a.type === 'dir') return 'dir';
  if (a.type === 'symlink') return 'symlink';
  return 'file';
}

async function resolvePath(baseRel, rawPath, followFinal) {
  let queue;
  try {
    queue = normalizePathParts(baseRel, rawPath);
  } catch (error) {
    return {status: errnoFromError(error), error: errorMessage(error)};
  }
  const out = [];
  let depth = 0;
  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return {status: E.INVAL, error: 'path escapes workspace'};
      out.pop();
      continue;
    }
    if (seg.includes('\0')) return {status: E.INVAL, error: 'path contains null bytes'};
    const candidate = out.length ? `${out.join('/')}/${seg}` : seg;
    let st = null;
    try { st = await statRaw(candidate); } catch (error) {
      if (error.code !== 'ENOENT') return {status: errnoFromError(error), error: errorMessage(error)};
    }
    const isFinal = queue.length === 0;
    if (st && st.type === 'symlink' && (followFinal || !isFinal)) {
      depth += 1;
      if (depth > SYMLINK_MAX_DEPTH) return {status: E.LOOP, error: 'too many symbolic links'};
      let target = st.target;
      if (typeof target !== 'string') {
        const r = await fetchJson(`/fs/readlink?root=workspace&path=${encodePath(candidate)}`);
        target = r.target;
      }
      if (typeof target !== 'string') return {status: E.INVAL, error: 'not a symlink'};
      const abs = target.startsWith('/');
      const targetParts = target.replace(/\\/g, '/').split('/').filter(s => s && s !== '.');
      if (abs) out.length = 0;
      queue = [...targetParts, ...queue];
      continue;
    }
    out.push(seg);
  }
  return {status: E.SUCCESS, path: out.join('/')};
}

// ---------------------------------------------------------------------------
// WASI stat conversions
// ---------------------------------------------------------------------------

function filetypeFor(type) {
  if (type === 'dir') return FT.DIRECTORY;
  if (type === 'symlink') return FT.SYMBOLIC_LINK;
  return FT.REGULAR_FILE;
}

function msToNs(ms) {
  const n = Number.isFinite(ms) ? ms : Date.now();
  return String(BigInt(Math.trunc(n)) * 1000000n);
}

function toWasiStat(a) {
  const mtime = msToNs(a.mtimeMs ?? a.atimeMs ?? Date.now());
  return {
    dev: String(a.dev ?? 1),
    ino: String(a.ino ?? 1),
    filetype: filetypeFor(a.type),
    nlink: String(a.nlink ?? (a.type === 'dir' ? 2 : 1)),
    size: String(a.size ?? (a.type === 'dir' ? 4096 : 0)),
    atim: mtime,
    mtim: mtime,
    ctim: mtime,
  };
}

function allocateFd(entry) {
  const fd = nextFd++;
  fdTable.set(fd, entry);
  return fd;
}

function getDirEntry(fd) {
  const entry = fdTable.get(fd);
  if (!entry || entry.kind !== 'dir') return null;
  return entry;
}

function getFileEntry(fd) {
  const entry = fdTable.get(fd);
  if (!entry || entry.kind !== 'file') return null;
  return entry;
}

function parseFstTimes(req) {
  const fstFlags = asNumber(req.fstFlags);
  const now = BigInt(Date.now()) * 1000000n;
  const out = {};
  if ((fstFlags & FSTFLAGS_ATIM_NOW) !== 0) out.atimeMs = Number(now / 1000000n);
  else if ((fstFlags & FSTFLAGS_ATIM) !== 0) out.atimeMs = Number(asBigInt(asString(req.atim)) / 1000000n);
  if ((fstFlags & FSTFLAGS_MTIM_NOW) !== 0) out.mtimeMs = Number(now / 1000000n);
  else if ((fstFlags & FSTFLAGS_MTIM) !== 0) out.mtimeMs = Number(asBigInt(asString(req.mtim)) / 1000000n);
  return out;
}

// ---------------------------------------------------------------------------
// WASI path/fd operations
// ---------------------------------------------------------------------------

async function pathOpen(req) {
  const dirEntry = getDirEntry(asNumber(req.dirFd));
  if (!dirEntry) return fail(E.BADF, 'invalid directory fd');
  const dirflags = asNumber(req.dirflags);
  const oflags = asNumber(req.oflags);
  const fdflags = asNumber(req.fdflags);
  const followFinal = (dirflags & LOOKUPFLAGS_SYMLINK_FOLLOW) !== 0 || dirflags === 0;
  const resolved = await resolvePath(dirEntry.path, asString(req.path), followFinal);
  if (resolved.status !== E.SUCCESS) return fail(resolved.status, resolved.error);
  const rel = resolved.path;
  const wantDir = (oflags & OFLAGS_DIRECTORY) !== 0;
  const wantCreate = (oflags & OFLAGS_CREAT) !== 0;
  const wantExcl = (oflags & OFLAGS_EXCL) !== 0;
  const wantTrunc = (oflags & OFLAGS_TRUNC) !== 0;

  if (wantDir) {
    if (wantCreate) {
      try { await postWorkspace('mkdir', rel, {query: {mode: String(0o755)}}); } catch (error) {
        if (error.code !== 'EEXIST') return fail(errnoFromError(error), errorMessage(error));
      }
    }
    let st;
    try { st = await statRaw(rel); } catch (error) {
      return fail(error.code === 'ENOENT' ? E.NOENT : errnoFromError(error), errorMessage(error));
    }
    if (st.type === 'symlink') return fail(E.LOOP, 'path resolves to a symbolic link');
    if (st.type !== 'dir') return fail(E.NOTDIR, 'not a directory');
    const fd = allocateFd({kind: 'dir', path: rel});
    return ok({fd, isDir: true});
  }

  let existing = null;
  try { existing = await statRaw(rel); } catch (error) {
    if (error.code !== 'ENOENT') return fail(errnoFromError(error), errorMessage(error));
  }
  if (existing && existing.type === 'symlink') {
    return fail(E.LOOP, 'path resolves to a symbolic link');
  }
  if (existing && existing.type === 'dir') return fail(E.ISDIR, 'path is a directory');
  if (!existing && !wantCreate) return fail(E.NOENT, 'file does not exist');
  if (existing && wantExcl && wantCreate) return fail(E.EXIST, 'file already exists');

  let created = false;
  if (!existing) {
    try {
      await postWorkspace('create', rel, {query: {mode: String(0o644)}});
      created = true;
    } catch (error) {
      return fail(errnoFromError(error), errorMessage(error));
    }
  }
  if (wantTrunc && !created) {
    try {
      await postWorkspace('setattr', rel, {
        body: JSON.stringify({size: 0}),
        headers: {'content-type': 'application/json'},
      });
    } catch (error) {
      return fail(errnoFromError(error), errorMessage(error));
    }
  }
  let size = 0;
  if (!created) {
    try { size = asNumber((await statRaw(rel)).size); } catch {}
  }
  const fd = allocateFd({
    kind: 'file',
    path: rel,
    offset: (fdflags & FDFLAGS_APPEND) !== 0 ? BigInt(size) : 0n,
    append: (fdflags & FDFLAGS_APPEND) !== 0,
  });
  return ok({fd, isDir: false});
}

async function pathCreateDirectory(req) {
  const dirEntry = getDirEntry(asNumber(req.dirFd));
  if (!dirEntry) return fail(E.BADF, 'invalid directory fd');
  const resolved = await resolvePath(dirEntry.path, asString(req.path), false);
  if (resolved.status !== E.SUCCESS) return fail(resolved.status, resolved.error);
  if (!resolved.path) return fail(E.EXIST, 'directory already exists');
  try {
    await postWorkspace('mkdir', resolved.path, {query: {mode: String(0o755)}});
    listGeneration++;
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function pathFilestatGet(req) {
  const dirEntry = getDirEntry(asNumber(req.dirFd));
  if (!dirEntry) return fail(E.BADF, 'invalid directory fd');
  const followFinal = (asNumber(req.flags) & LOOKUPFLAGS_SYMLINK_FOLLOW) !== 0;
  const resolved = await resolvePath(dirEntry.path, asString(req.path), followFinal);
  if (resolved.status !== E.SUCCESS) return fail(resolved.status, resolved.error);
  try {
    const st = await statRaw(resolved.path);
    return ok(toWasiStat(st));
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function pathFilestatSetTimes(req) {
  const dirEntry = getDirEntry(asNumber(req.dirFd));
  if (!dirEntry) return fail(E.BADF, 'invalid directory fd');
  const followFinal = (asNumber(req.flags) & LOOKUPFLAGS_SYMLINK_FOLLOW) !== 0;
  const resolved = await resolvePath(dirEntry.path, asString(req.path), followFinal);
  if (resolved.status !== E.SUCCESS) return fail(resolved.status, resolved.error);
  const attrs = parseFstTimes(req);
  try {
    await postWorkspace('setattr', resolved.path, {
      body: JSON.stringify(attrs),
      headers: {'content-type': 'application/json'},
    });
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function pathUnlinkFile(req) {
  const dirEntry = getDirEntry(asNumber(req.dirFd));
  if (!dirEntry) return fail(E.BADF, 'invalid directory fd');
  const resolved = await resolvePath(dirEntry.path, asString(req.path), false);
  if (resolved.status !== E.SUCCESS) return fail(resolved.status, resolved.error);
  try {
    await postWorkspace('remove', resolved.path, {query: {dir: '0'}});
    listGeneration++;
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function pathRemoveDirectory(req) {
  const dirEntry = getDirEntry(asNumber(req.dirFd));
  if (!dirEntry) return fail(E.BADF, 'invalid directory fd');
  const resolved = await resolvePath(dirEntry.path, asString(req.path), false);
  if (resolved.status !== E.SUCCESS) return fail(resolved.status, resolved.error);
  if (!resolved.path) return fail(E.BUSY, 'cannot remove workspace root');
  try {
    await postWorkspace('remove', resolved.path, {query: {dir: '1'}});
    listGeneration++;
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function pathRename(req) {
  const oldDir = getDirEntry(asNumber(req.oldDirFd));
  const newDir = getDirEntry(asNumber(req.newDirFd));
  if (!oldDir) return fail(E.BADF, 'invalid old dir fd');
  if (!newDir) return fail(E.BADF, 'invalid new dir fd');
  const oldResolved = await resolvePath(oldDir.path, asString(req.oldPath), false);
  if (oldResolved.status !== E.SUCCESS) return fail(oldResolved.status, oldResolved.error);
  const newResolved = await resolvePath(newDir.path, asString(req.newPath), false);
  if (newResolved.status !== E.SUCCESS) return fail(newResolved.status, newResolved.error);
  if (!oldResolved.path || !newResolved.path) return fail(E.INVAL, 'cannot rename workspace root');
  try {
    await postWorkspace('rename', oldResolved.path, {query: {to: '/' + newResolved.path}});
    listGeneration++;
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function pathReadlink(req) {
  const dirEntry = getDirEntry(asNumber(req.dirFd));
  if (!dirEntry) return fail(E.BADF, 'invalid directory fd');
  const resolved = await resolvePath(dirEntry.path, asString(req.path), false);
  if (resolved.status !== E.SUCCESS) return fail(resolved.status, resolved.error);
  try {
    const st = await statRaw(resolved.path);
    if (st.type !== 'symlink') return fail(E.INVAL, 'path is not a symbolic link');
    let target = st.target;
    if (typeof target !== 'string') {
      const r = await fetchJson(`/fs/readlink?root=workspace&path=${encodePath(resolved.path)}`);
      target = r.target;
    }
    if (typeof target !== 'string') return fail(E.INVAL, 'path is not a symbolic link');
    return ok({target});
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function pathSymlink(req) {
  const dirEntry = getDirEntry(asNumber(req.dirFd));
  if (!dirEntry) return fail(E.BADF, 'invalid directory fd');
  const targetPath = asString(req.targetPath);
  if (!targetPath || targetPath.includes('\0')) return fail(E.INVAL, 'invalid symlink target');
  const resolved = await resolvePath(dirEntry.path, asString(req.linkPath), false);
  if (resolved.status !== E.SUCCESS) return fail(resolved.status, resolved.error);
  if (!resolved.path) return fail(E.PERM, 'cannot replace workspace root');
  try {
    await statRaw(resolved.path);
    return fail(E.EXIST, 'path already exists');
  } catch (error) {
    if (error.code !== 'ENOENT') return fail(errnoFromError(error), errorMessage(error));
  }
  try {
    await postWorkspace('symlink', resolved.path, {query: {target: targetPath}});
    listGeneration++;
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function fdReadInternal(req, positional) {
  const entry = getFileEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid file fd');
  const len = Math.max(0, Math.min(asNumber(req.len), DATA_BYTES));
  const offset = positional
    ? Number(asBigInt(asString(req.offset)))
    : Number(entry.offset);
  try {
    const data = len > 0 ? await readRaw(entry.path, offset, len) : new Uint8Array(0);
    if (!positional) entry.offset += BigInt(data.byteLength);
    return {status: E.SUCCESS, data};
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

function fdRead(req) {
  return fdReadInternal(req, false);
}

function fdPread(req) {
  return fdReadInternal(req, true);
}

async function writeInternal(entry, data, offset) {
  await postWorkspace('write', entry.path, {
    query: {offset: String(offset), truncate: '0'},
    body: data,
    headers: {'content-type': 'application/octet-stream'},
  });
  return data.byteLength;
}

async function fdWrite(req, data) {
  const entry = getFileEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid file fd');
  try {
    const n = await writeInternal(entry, data, Number(entry.offset));
    entry.offset += BigInt(n);
    return ok({nwritten: n});
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function fdPwrite(req, data) {
  const entry = getFileEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid file fd');
  try {
    const n = await writeInternal(entry, data, Number(asBigInt(asString(req.offset))));
    return ok({nwritten: n});
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function fdSeek(req) {
  const entry = getFileEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid file fd');
  const whence = asNumber(req.whence);
  const offset = asBigInt(asString(req.offset));
  let next;
  if (whence === WHENCE_SET) next = offset;
  else if (whence === WHENCE_CUR) next = entry.offset + offset;
  else if (whence === WHENCE_END) {
    try {
      const st = await statRaw(entry.path);
      next = BigInt(asNumber(st.size)) + offset;
    } catch (error) {
      return fail(errnoFromError(error), errorMessage(error));
    }
  } else {
    return fail(E.INVAL, 'invalid seek whence');
  }
  if (next < 0n) return fail(E.INVAL, 'invalid seek target');
  entry.offset = next;
  return ok({offset: next.toString()});
}

function fdTell(req) {
  const entry = getFileEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid file fd');
  return ok({offset: entry.offset.toString()});
}

function fdClose(req) {
  const fd = asNumber(req.fd);
  if (fd === ROOT_FD) return ok();
  if (!fdTable.has(fd)) return fail(E.BADF, 'fd is not open');
  fdTable.delete(fd);
  return ok();
}

function fdSync(req) {
  const entry = getFileEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid file fd');
  return ok();
}

async function fdFilestatGet(req) {
  const entry = fdTable.get(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'fd is not open');
  try {
    const st = await statRaw(entry.path);
    return ok(toWasiStat(st));
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function fdFilestatSetSize(req) {
  const entry = getFileEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid file fd');
  const size = Number(asBigInt(asString(req.size)));
  try {
    await postWorkspace('setattr', entry.path, {
      body: JSON.stringify({size}),
      headers: {'content-type': 'application/json'},
    });
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

async function fdFilestatSetTimes(req) {
  const entry = fdTable.get(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'fd is not open');
  const attrs = parseFstTimes(req);
  try {
    await postWorkspace('setattr', entry.path, {
      body: JSON.stringify(attrs),
      headers: {'content-type': 'application/json'},
    });
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

function fdFdstatGet(req) {
  const entry = fdTable.get(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'fd is not open');
  return ok({
    filetype: entry.kind === 'dir' ? FT.DIRECTORY : FT.REGULAR_FILE,
    flags: entry.append ? FDFLAGS_APPEND : 0,
  });
}

async function fdReaddirSingle(req) {
  const entry = getDirEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid directory fd');
  const cookie = asBigInt(asString(req.cookie));
  if (cookie === 0n) {
    return ok({present: true, d_next: '1', d_ino: '1', name: '.', d_type: FT.DIRECTORY});
  }
  if (cookie === 1n) {
    return ok({present: true, d_next: '2', d_ino: '1', name: '..', d_type: FT.DIRECTORY});
  }
  const index = Number(cookie - 2n);
  let rows;
  const cached = listCache.get(entry.path);
  if (cached && cached.gen === listGeneration) {
    rows = cached.rows;
  } else {
    try {
      const res = await listRaw(entry.path);
      rows = (res.entries || []).map(e => ({
        name: e.name,
        path: entry.path ? `${entry.path}/${e.name}` : e.name,
        type: e.type === 'dir' ? FT.DIRECTORY : e.type === 'symlink' ? FT.SYMBOLIC_LINK : FT.REGULAR_FILE,
        ino: e.ino ?? 1,
      }));
      rows.sort((a, b) => a.name.localeCompare(b.name));
      listCache.set(entry.path, {gen: listGeneration, rows});
    } catch (error) {
      return fail(errnoFromError(error), errorMessage(error));
    }
  }
  // Directories can change without our worker seeing it (host edits); refresh
  // on first cookie of each readdir pass.
  if (Number(cookie) === 2) {
    try {
      const res = await listRaw(entry.path);
      rows = (res.entries || []).map(e => ({
        name: e.name,
        path: entry.path ? `${entry.path}/${e.name}` : e.name,
        type: e.type === 'dir' ? FT.DIRECTORY : e.type === 'symlink' ? FT.SYMBOLIC_LINK : FT.REGULAR_FILE,
        ino: e.ino ?? 1,
      }));
      rows.sort((a, b) => a.name.localeCompare(b.name));
      listCache.set(entry.path, {gen: listGeneration, rows});
    } catch (error) {
      return fail(errnoFromError(error), errorMessage(error));
    }
  }
  if (index < 0 || index >= rows.length) return ok({present: false});
  const row = rows[index];
  return ok({
    present: true,
    d_next: String(index + 3),
    d_ino: String(row.ino),
    name: row.name,
    d_type: row.type,
  });
}

async function fdAllocate(req) {
  const entry = getFileEntry(asNumber(req.fd));
  if (!entry) return fail(E.BADF, 'invalid file fd');
  const needed = asBigInt(asString(req.offset)) + asBigInt(asString(req.len));
  try {
    const st = await statRaw(entry.path);
    if (needed > BigInt(asNumber(st.size))) {
      await postWorkspace('setattr', entry.path, {
        body: JSON.stringify({size: Number(needed)}),
        headers: {'content-type': 'application/json'},
      });
    }
    return ok();
  } catch (error) {
    return fail(errnoFromError(error), errorMessage(error));
  }
}

// ---------------------------------------------------------------------------
// Async workspace API (used by the optional file manager; kept minimal)
// ---------------------------------------------------------------------------

async function handleAsyncRequest(request) {
  let response;
  try {
    if (request.op === 'list') {
      const res = await listRaw('');
      const entries = (res.entries || []).map(e => ({
        name: e.name,
        path: `/workspace/${e.name}`,
        type: e.type === 'dir' ? 'directory' : 'file',
        size: e.size,
        modifiedMs: e.mtimeMs,
      }));
      response = {type: 'workspace:resp', id: request.id, op: request.op, ok: true, result: {path: '/workspace', entries}};
    } else if (request.op === 'download') {
      const rel = asString(request.path).replace(/^\/?workspace\/?/, '');
      const st = await statRaw(rel);
      const data = await readRaw(rel, 0, asNumber(st.size));
      response = {type: 'workspace:resp', id: request.id, op: request.op, ok: true, data: data.buffer};
      self.postMessage(response, [response.data]);
      return;
    } else {
      response = {type: 'workspace:resp', id: request.id, op: request.op, ok: false, error: `unsupported async op ${request.op}`};
    }
  } catch (error) {
    response = {type: 'workspace:resp', id: request.id, op: request.op, ok: false, error: errorMessage(error)};
  }
  self.postMessage(response);
}
