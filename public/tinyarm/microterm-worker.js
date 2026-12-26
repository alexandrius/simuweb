/* global WASI, ConsoleStdout, Directory, File, Fd, PreopenDirectory, wasi, TinyArmJitHost */
/* Microterm TinyARM Wasm + SMP + JIT + Chunked R2/OPFS + Workspace + WSNet Worker */

// Every file here is of the version in this worker's address.
const VERSION = self.location.search;
importScripts('./browser_wasi_shim/index.js' + VERSION);
importScripts('./tinyarm-jit.js' + VERSION);

// Fix WASI preview1 Filestat layout in browser_wasi_shim (atim/mtim/ctim must be
// 8-byte aligned at offsets 40, 48, 56; the bundled shim wrote 38, 46, 52 which
// corrupted the upper bytes of size and all timestamps).
if (typeof wasi !== 'undefined' && wasi.Filestat && wasi.Filestat.prototype) {
  wasi.Filestat.prototype.write_bytes = function write_bytes(view, ptr) {
    view.setBigUint64(ptr, this.dev, true);
    view.setBigUint64(ptr + 8, this.ino, true);
    view.setUint8(ptr + 16, this.filetype);
    view.setBigUint64(ptr + 24, this.nlink > 0n ? this.nlink : 1n, true);
    view.setBigUint64(ptr + 32, this.size, true);
    view.setBigUint64(ptr + 40, this.atim, true);
    view.setBigUint64(ptr + 48, this.mtim, true);
    view.setBigUint64(ptr + 56, this.ctim, true);
  };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const snapTextDecoder = new TextDecoder();

const SOCKET_LISTEN_FD = 4;
const SOCKET_CONN_FD = 5;

const WORKSPACE_SYNC_REQ_SEQ = 0;
const WORKSPACE_SYNC_ACK_SEQ = 1;
const WORKSPACE_SYNC_OP = 2;
const WORKSPACE_SYNC_REQ_JSON_LEN = 3;
const WORKSPACE_SYNC_REQ_DATA_LEN = 4;
const WORKSPACE_SYNC_RESP_STATUS = 5;
const WORKSPACE_SYNC_RESP_JSON_LEN = 6;
const WORKSPACE_SYNC_RESP_DATA_LEN = 7;
const WORKSPACE_SYNC_WAIT_TIMEOUT_MS = 30000;
const ROOT_REMOTE_FD = 1;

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

let started = false;
let stdinFd = null;
let cpuWorkers = [];
let opfsRootfsHandle = null;
let opfsDiskPort = null;
let opfsDiskCtrl = null;
let opfsDiskInode = null;
let opfsSnapBinHandle = null;
let opfsSnapMetaHandle = null;
let snapshotMetaTemplate = null;
let pendingSnapshotReq = null;
let snapStdoutBuf = '';

// Socket SAB bridge state (matching net-ws-delegate.ts)
let streamCtrl = null;
let streamStatus = null;
let streamLen = null;
let streamReadable = null;
let streamData = null;

// Workspace OPFS sync SAB bridge state (matching workspace-fs-worker.ts)
let wsSync = null;

function initSocketBridge(shared) {
  if (!shared) return;
  streamCtrl = new Int32Array(shared, 0, 1);
  streamStatus = new Int32Array(shared, 4, 1);
  streamLen = new Int32Array(shared, 8, 1);
  streamReadable = new Int32Array(shared, 12, 1);
  streamData = new Uint8Array(shared, 16);
}

function initWorkspaceBridge(sync) {
  if (!sync || !sync.control || !sync.json || !sync.data || !sync.syncPort) return;
  const control = new Int32Array(sync.control);
  wsSync = {
    control,
    json: new Uint8Array(sync.json),
    data: new Uint8Array(sync.data),
    port: sync.syncPort,
    seq: Atomics.load(control, WORKSPACE_SYNC_REQ_SEQ),
  };
  sync.syncPort.start();
}

function sockIsReadableFast() {
  if (!streamReadable) return false;
  return Atomics.load(streamReadable, 0) !== 0;
}

function sockWaitReply() {
  for (;;) {
    const res = Atomics.wait(streamCtrl, 0, 0, 5000);
    if (res === 'ok' || res === 'not-equal') {
      if (Atomics.load(streamCtrl, 0) !== 0) break;
    }
  }
  Atomics.store(streamCtrl, 0, 0);
}

function sockAccept() {
  if (!streamCtrl) return false;
  Atomics.store(streamCtrl, 0, 0);
  postMessage({type: 'accept'});
  sockWaitReply();
  if (streamStatus[0] < 0) return false;
  return streamData[0] === 1;
}

function sockSend(buf) {
  if (!streamCtrl) return -1;
  Atomics.store(streamCtrl, 0, 0);
  postMessage({type: 'send', buf}, [buf]);
  sockWaitReply();
  return streamStatus[0];
}

function sockRecv(len) {
  if (!streamCtrl) return -1;
  const bounded = Math.min(len, streamData.length);
  Atomics.store(streamCtrl, 0, 0);
  postMessage({type: 'recv', len: bounded});
  sockWaitReply();
  if (streamStatus[0] < 0) return streamStatus[0];
  const n = streamLen[0];
  return streamData.slice(0, n);
}

// ---------------------------------------------------------------------------
// Stdin Ring Buffer FD (MTMUX1 framed input from main thread)
// ---------------------------------------------------------------------------
class StdinFd extends Fd {
  constructor(sharedBuffer) {
    super();
    this.ctrl = sharedBuffer ? new Int32Array(sharedBuffer, 0, 2) : null;
    this.data = sharedBuffer ? new Uint8Array(sharedBuffer, 8) : null;
    this.fallbackQueue = [];
  }

  pushBytes(bytes) {
    if (!bytes || bytes.length === 0) return;
    if (!this.ctrl) {
      this.fallbackQueue.push(bytes);
    }
  }

  fd_fdstat_get() {
    const fdstat = new wasi.Fdstat(wasi.FILETYPE_CHARACTER_DEVICE, 0);
    fdstat.fs_rights_base = BigInt(wasi.RIGHTS_FD_READ);
    fdstat.fs_rights_inherited = 0n;
    return {ret: wasi.ERRNO_SUCCESS, fdstat};
  }

  fd_filestat_get() {
    return {
      ret: wasi.ERRNO_SUCCESS,
      filestat: new wasi.Filestat(0n, wasi.FILETYPE_CHARACTER_DEVICE, 0n),
    };
  }

  fd_read(size) {
    if (!this.ctrl || !this.data) {
      if (this.fallbackQueue.length === 0) {
        return {ret: wasi.ERRNO_SUCCESS, data: new Uint8Array(0)};
      }
      const head = this.fallbackQueue[0];
      if (head.length <= size) {
        this.fallbackQueue.shift();
        return {ret: wasi.ERRNO_SUCCESS, data: head};
      }
      this.fallbackQueue[0] = head.subarray(size);
      return {ret: wasi.ERRNO_SUCCESS, data: head.slice(0, size)};
    }

    const capacity = this.data.length;
    let read = Atomics.load(this.ctrl, 0);
    const write = Atomics.load(this.ctrl, 1);
    const available = write >= read ? write - read : capacity - read + write;
    if (available === 0) {
      return {ret: wasi.ERRNO_SUCCESS, data: new Uint8Array(0)};
    }

    const count = Math.min(size, available);
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i += 1) {
      out[i] = this.data[read];
      read = (read + 1) % capacity;
    }
    Atomics.store(this.ctrl, 0, read);
    return {ret: wasi.ERRNO_SUCCESS, data: out};
  }

  fd_read_ready() {
    if (!this.ctrl || !this.data) return this.fallbackQueue.length > 0;
    return Atomics.load(this.ctrl, 0) !== Atomics.load(this.ctrl, 1);
  }
}

class ReservedSocketFd extends Fd {
  fd_fdstat_get() {
    return {
      ret: wasi.ERRNO_SUCCESS,
      fdstat: new wasi.Fdstat(wasi.FILETYPE_SOCKET_STREAM, wasi.FDFLAGS_NONBLOCK),
    };
  }
}

// ---------------------------------------------------------------------------
// RootFS Inodes: OPFS SyncAccessHandle (zero JS heap RAM!) + Chunked Memory fallback
// ---------------------------------------------------------------------------
class OpfsSyncFileInode {
  constructor(syncHandle, size) {
    this.ino = 0x200001n;
    this.handle = syncHandle;
    this.size = Number(size) || 0;
  }

  stat() {
    return new wasi.Filestat(this.ino, wasi.FILETYPE_REGULAR_FILE, BigInt(this.size));
  }

  path_open() {
    return {ret: wasi.ERRNO_SUCCESS, fd_obj: new OpenOpfsSyncFile(this)};
  }

  readRange(offset, length) {
    if (offset < 0 || offset >= this.size || length <= 0) return new Uint8Array(0);
    const actual = Math.min(length, this.size - offset);
    const out = new Uint8Array(actual);
    const n = this.handle.read(out, {at: offset});
    return n === actual ? out : out.subarray(0, n);
  }
}

class OpenOpfsSyncFile extends Fd {
  constructor(inode) {
    super();
    this.inode = inode;
    this.file_pos = 0n;
  }

  fd_fdstat_get() {
    return {ret: wasi.ERRNO_SUCCESS, fdstat: new wasi.Fdstat(wasi.FILETYPE_REGULAR_FILE, 0)};
  }

  fd_filestat_get() {
    return {ret: wasi.ERRNO_SUCCESS, filestat: this.inode.stat()};
  }

  fd_read(size) {
    const data = this.inode.readRange(Number(this.file_pos), Number(size));
    this.file_pos += BigInt(data.length);
    return {ret: wasi.ERRNO_SUCCESS, data};
  }

  fd_pread(size, offset) {
    const data = this.inode.readRange(Number(offset), Number(size));
    return {ret: wasi.ERRNO_SUCCESS, data};
  }

  fd_seek(offset, whence) {
    let next;
    switch (whence) {
      case wasi.WHENCE_SET: next = offset; break;
      case wasi.WHENCE_CUR: next = this.file_pos + offset; break;
      case wasi.WHENCE_END: next = BigInt(this.inode.size) + offset; break;
      default: return {ret: wasi.ERRNO_INVAL, offset: 0n};
    }
    if (next < 0n) return {ret: wasi.ERRNO_INVAL, offset: 0n};
    this.file_pos = next;
    return {ret: wasi.ERRNO_SUCCESS, offset: this.file_pos};
  }

  fd_tell() {
    return {ret: wasi.ERRNO_SUCCESS, offset: this.file_pos};
  }

  fd_write() { return {ret: wasi.ERRNO_BADF, nwritten: 0}; }
  fd_pwrite() { return {ret: wasi.ERRNO_BADF, nwritten: 0}; }
}

class StatOnlyFileInode {
  constructor(size) {
    this.ino = 0x200004n;
    this.size = Number(size) || 0;
  }

  stat() {
    return new wasi.Filestat(this.ino, wasi.FILETYPE_REGULAR_FILE, BigInt(this.size));
  }

  path_open() {
    return {ret: wasi.ERRNO_NOENT, fd_obj: null};
  }
}

// Writable OPFS Snapshot File (/snap/snapshot.bin) backed directly by
// FileSystemSyncAccessHandle (zero JS heap copy, Safari/WebKit safe via non-shared scratch).
const SNAP_SCRATCH_BYTES = 256 * 1024;
const snapScratch = new Uint8Array(SNAP_SCRATCH_BYTES);

class OpfsSnapshotFileInode {
  constructor(syncHandle) {
    this.ino = 0x200005n;
    this.handle = syncHandle;
  }

  stat() {
    const size = this.handle ? this.handle.getSize() : 0;
    return new wasi.Filestat(this.ino, wasi.FILETYPE_REGULAR_FILE, BigInt(size));
  }

  path_open(oflags) {
    if (!this.handle) return {ret: wasi.ERRNO_IO, fd_obj: null};
    if ((oflags & wasi.OFLAGS_TRUNC) !== 0) {
      this.handle.truncate(0);
    }
    return {ret: wasi.ERRNO_SUCCESS, fd_obj: new OpenOpfsSnapshotFile(this)};
  }

  readRange(offset, length) {
    const size = this.handle.getSize();
    const off = Number(offset);
    const len = Number(length);
    if (off < 0 || off >= size || len <= 0) return new Uint8Array(0);
    const actual = Math.min(len, size - off);
    const out = new Uint8Array(actual);
    let done = 0;
    while (done < actual) {
      const take = Math.min(actual - done, 4 * 1024 * 1024);
      const n = this.handle.read(out.subarray(done, done + take), {at: off + done});
      if (n <= 0) break;
      done += n;
    }
    return done === actual ? out : out.subarray(0, done);
  }

  writeRange(offset, data) {
    const off = Number(offset);
    if (off < 0) return {ok: false, written: 0};
    const total = data.byteLength;
    let written = 0;
    while (written < total) {
      const take = Math.min(total - written, snapScratch.byteLength);
      const view = snapScratch.subarray(0, take);
      view.set(data.subarray(written, written + take));
      this.handle.write(view, {at: off + written});
      written += take;
    }
    return {ok: true, written};
  }
}

class OpenOpfsSnapshotFile extends Fd {
  constructor(inode) {
    super();
    this.inode = inode;
    this.file_pos = 0n;
  }

  fd_fdstat_get() {
    const fdstat = new wasi.Fdstat(wasi.FILETYPE_REGULAR_FILE, 0);
    fdstat.fs_rights_base = 0x1fffffffn;
    fdstat.fs_rights_inherited = 0n;
    return {ret: wasi.ERRNO_SUCCESS, fdstat};
  }

  fd_filestat_get() {
    return {ret: wasi.ERRNO_SUCCESS, filestat: this.inode.stat()};
  }

  fd_filestat_set_size(size) {
    try {
      this.inode.handle.truncate(Number(size));
      return wasi.ERRNO_SUCCESS;
    } catch (_) {
      return wasi.ERRNO_IO;
    }
  }

  fd_read(size) {
    const data = this.inode.readRange(this.file_pos, size);
    this.file_pos += BigInt(data.length);
    return {ret: wasi.ERRNO_SUCCESS, data};
  }

  fd_pread(size, offset) {
    const data = this.inode.readRange(offset, size);
    return {ret: wasi.ERRNO_SUCCESS, data};
  }

  fd_write(data) {
    try {
      const res = this.inode.writeRange(this.file_pos, data);
      if (!res.ok) return {ret: wasi.ERRNO_IO, nwritten: res.written};
      this.file_pos += BigInt(res.written);
      return {ret: wasi.ERRNO_SUCCESS, nwritten: res.written};
    } catch (_) {
      return {ret: wasi.ERRNO_IO, nwritten: 0};
    }
  }

  fd_pwrite(data, offset) {
    try {
      const res = this.inode.writeRange(offset, data);
      if (!res.ok) return {ret: wasi.ERRNO_IO, nwritten: res.written};
      return {ret: wasi.ERRNO_SUCCESS, nwritten: res.written};
    } catch (_) {
      return {ret: wasi.ERRNO_IO, nwritten: 0};
    }
  }

  fd_seek(offset, whence) {
    let next;
    const size = BigInt(this.inode.handle.getSize());
    switch (whence) {
      case wasi.WHENCE_SET: next = offset; break;
      case wasi.WHENCE_CUR: next = this.file_pos + offset; break;
      case wasi.WHENCE_END: next = size + offset; break;
      default: return {ret: wasi.ERRNO_INVAL, offset: 0n};
    }
    if (next < 0n) return {ret: wasi.ERRNO_INVAL, offset: 0n};
    this.file_pos = next;
    return {ret: wasi.ERRNO_SUCCESS, offset: this.file_pos};
  }

  fd_tell() {
    return {ret: wasi.ERRNO_SUCCESS, offset: this.file_pos};
  }

  fd_sync() {
    try {
      this.inode.handle.flush();
      return wasi.ERRNO_SUCCESS;
    } catch (_) {
      return wasi.ERRNO_IO;
    }
  }

  fd_datasync() {
    return this.fd_sync();
  }

  fd_close() {
    return wasi.ERRNO_SUCCESS;
  }
}

// ---------------------------------------------------------------------------
// Writable Sparse OPFS Data Disk (drive1 -> /dev/vdb -> /home)
// ---------------------------------------------------------------------------
const DISK_OP_READ = 1;
const DISK_OP_WRITE = 2;
const DISK_OP_FLUSH = 3;
const DISK_OP_CLOSE = 4;

class OpfsSparseDiskInode {
  constructor(opPort, ctrl, payload, sizeBytes) {
    this.ino = 0x200003n;
    this.opPort = opPort;
    this.ctrl = ctrl;
    this.payload = payload;
    this.size = Number(sizeBytes) || 0;
  }

  stat() {
    return new wasi.Filestat(this.ino, wasi.FILETYPE_REGULAR_FILE, BigInt(this.size));
  }

  path_open() {
    return {ret: wasi.ERRNO_SUCCESS, fd_obj: new OpenOpfsSparseDiskFile(this)};
  }

  rpc(op, offset, len) {
    const offNum = Number(offset);
    const offLo = offNum >>> 0;
    const offHi = Math.floor(offNum / 4294967296) >>> 0;
    Atomics.store(this.ctrl, 1, op);
    Atomics.store(this.ctrl, 2, offLo);
    Atomics.store(this.ctrl, 3, offHi);
    Atomics.store(this.ctrl, 4, len | 0);
    Atomics.store(this.ctrl, 5, 0);
    Atomics.store(this.ctrl, 0, 1);
    this.opPort.postMessage({type: 'op'});
    while (Atomics.load(this.ctrl, 0) === 1) {
      Atomics.wait(this.ctrl, 0, 1, 250);
    }
    const st = Atomics.load(this.ctrl, 0);
    const done = Atomics.load(this.ctrl, 5);
    Atomics.store(this.ctrl, 0, 0);
    return {ok: st === 2, done};
  }

  readRange(offset, length) {
    const off = Number(offset);
    const len = Number(length);
    if (off < 0 || off >= this.size || len <= 0) return new Uint8Array(0);
    const actual = Math.min(len, this.size - off);
    const out = new Uint8Array(actual);
    const maxChunk = this.payload.byteLength;
    let done = 0;
    while (done < actual) {
      const take = Math.min(actual - done, maxChunk);
      const res = this.rpc(DISK_OP_READ, off + done, take);
      if (!res.ok) return null;
      const n = Math.min(take, res.done);
      out.set(this.payload.subarray(0, n), done);
      done += n;
      if (n < take) break;
    }
    return done === actual ? out : out.subarray(0, done);
  }

  writeRange(offset, data) {
    const off = Number(offset);
    if (off < 0 || off >= this.size) return {ok: false, written: 0};
    const actual = Math.min(data.byteLength, this.size - off);
    const maxChunk = this.payload.byteLength;
    let written = 0;
    while (written < actual) {
      const take = Math.min(actual - written, maxChunk);
      this.payload.set(data.subarray(written, written + take), 0);
      const res = this.rpc(DISK_OP_WRITE, off + written, take);
      if (!res.ok) return {ok: false, written};
      const n = Math.min(take, res.done);
      written += n;
      if (n < take) break;
    }
    return {ok: true, written};
  }

  flush() {
    return this.rpc(DISK_OP_FLUSH, 0, 0).ok;
  }
}

class OpenOpfsSparseDiskFile extends Fd {
  constructor(inode) {
    super();
    this.inode = inode;
    this.file_pos = 0n;
  }

  fd_fdstat_get() {
    const fdstat = new wasi.Fdstat(wasi.FILETYPE_REGULAR_FILE, 0);
    fdstat.fs_rights_base = 0x1fffffffn;
    fdstat.fs_rights_inherited = 0n;
    return {ret: wasi.ERRNO_SUCCESS, fdstat};
  }

  fd_filestat_get() {
    return {ret: wasi.ERRNO_SUCCESS, filestat: this.inode.stat()};
  }

  fd_read(size) {
    const data = this.inode.readRange(this.file_pos, size);
    if (data === null) return {ret: wasi.ERRNO_IO, data: new Uint8Array(0)};
    this.file_pos += BigInt(data.length);
    return {ret: wasi.ERRNO_SUCCESS, data};
  }

  fd_pread(size, offset) {
    const data = this.inode.readRange(offset, size);
    if (data === null) return {ret: wasi.ERRNO_IO, data: new Uint8Array(0)};
    return {ret: wasi.ERRNO_SUCCESS, data};
  }

  fd_write(data) {
    const res = this.inode.writeRange(this.file_pos, data);
    if (!res.ok) return {ret: wasi.ERRNO_IO, nwritten: res.written};
    this.file_pos += BigInt(res.written);
    return {ret: wasi.ERRNO_SUCCESS, nwritten: res.written};
  }

  fd_pwrite(data, offset) {
    const res = this.inode.writeRange(offset, data);
    if (!res.ok) return {ret: wasi.ERRNO_IO, nwritten: res.written};
    return {ret: wasi.ERRNO_SUCCESS, nwritten: res.written};
  }

  fd_seek(offset, whence) {
    let next;
    switch (whence) {
      case wasi.WHENCE_SET: next = offset; break;
      case wasi.WHENCE_CUR: next = this.file_pos + offset; break;
      case wasi.WHENCE_END: next = BigInt(this.inode.size) + offset; break;
      default: return {ret: wasi.ERRNO_INVAL, offset: 0n};
    }
    if (next < 0n) return {ret: wasi.ERRNO_INVAL, offset: 0n};
    this.file_pos = next;
    return {ret: wasi.ERRNO_SUCCESS, offset: this.file_pos};
  }

  fd_tell() {
    return {ret: wasi.ERRNO_SUCCESS, offset: this.file_pos};
  }

  fd_sync() {
    return this.inode.flush() ? wasi.ERRNO_SUCCESS : wasi.ERRNO_IO;
  }

  fd_datasync() {
    return this.fd_sync();
  }

  fd_allocate() {
    return wasi.ERRNO_SUCCESS;
  }
}

class ChunkedMemoryInode {
  constructor(chunks, offsets, totalSize) {
    this.ino = 0x200002n;
    this.chunks = chunks;
    this.offsets = offsets;
    this.size = totalSize;
  }

  stat() {
    return new wasi.Filestat(this.ino, wasi.FILETYPE_REGULAR_FILE, BigInt(this.size));
  }

  path_open() {
    return {ret: wasi.ERRNO_SUCCESS, fd_obj: new OpenOpfsSyncFile(this)};
  }

  findChunkIndex(cursor) {
    for (let i = this.offsets.length - 1; i >= 0; i -= 1) {
      if (cursor >= this.offsets[i]) return i;
    }
    return 0;
  }

  readRange(offset, length) {
    if (offset < 0 || offset >= this.size || length <= 0) return new Uint8Array(0);
    const actual = Math.min(length, this.size - offset);
    const out = new Uint8Array(actual);
    let written = 0;
    let cursor = offset;
    while (written < actual) {
      const idx = this.findChunkIndex(cursor);
      const chunk = this.chunks[idx];
      if (!chunk) break;
      const inChunkOffset = cursor - this.offsets[idx];
      const take = Math.min(chunk.byteLength - inChunkOffset, actual - written);
      if (take <= 0) break;
      out.set(chunk.subarray(inChunkOffset, inChunkOffset + take), written);
      written += take;
      cursor += take;
    }
    return written === actual ? out : out.subarray(0, written);
  }
}

// ---------------------------------------------------------------------------
// Workspace OPFS Synchronous RPC Bridge (mounted at /workspace inside '/')
// ---------------------------------------------------------------------------
function workspaceSyncCall(op, payload, dataBytes) {
  if (!wsSync) return {status: wasi.ERRNO_IO, json: {}, data: new Uint8Array(0)};
  const jsonBytes = textEncoder.encode(JSON.stringify(payload || {}));
  if (jsonBytes.byteLength > wsSync.json.byteLength) {
    return {status: wasi.ERRNO_NOMEM, json: {}, data: new Uint8Array(0)};
  }
  const reqDataLen = dataBytes ? dataBytes.byteLength : 0;
  if (reqDataLen > wsSync.data.byteLength) {
    return {status: wasi.ERRNO_NOMEM, json: {}, data: new Uint8Array(0)};
  }
  wsSync.json.set(jsonBytes, 0);
  if (dataBytes && reqDataLen > 0) {
    wsSync.data.set(dataBytes, 0);
  }

  const nextSeq = (wsSync.seq + 1) | 0;
  wsSync.seq = nextSeq;
  Atomics.store(wsSync.control, WORKSPACE_SYNC_OP, op);
  Atomics.store(wsSync.control, WORKSPACE_SYNC_REQ_JSON_LEN, jsonBytes.byteLength);
  Atomics.store(wsSync.control, WORKSPACE_SYNC_REQ_DATA_LEN, reqDataLen);
  Atomics.store(wsSync.control, WORKSPACE_SYNC_REQ_SEQ, nextSeq);
  Atomics.notify(wsSync.control, WORKSPACE_SYNC_REQ_SEQ, 1);
  wsSync.port.postMessage({type: 'workspace:sync:req', seq: nextSeq});

  const deadline = performance.now() + WORKSPACE_SYNC_WAIT_TIMEOUT_MS;
  while (Atomics.load(wsSync.control, WORKSPACE_SYNC_ACK_SEQ) !== nextSeq) {
    const remaining = Math.max(1, Math.floor(deadline - performance.now()));
    const waitResult = Atomics.wait(wsSync.control, WORKSPACE_SYNC_ACK_SEQ, nextSeq - 1, Math.min(remaining, 250));
    if (waitResult === 'timed-out' && performance.now() >= deadline) {
      return {status: wasi.ERRNO_TIMEDOUT, json: {}, data: new Uint8Array(0)};
    }
  }

  const status = Atomics.load(wsSync.control, WORKSPACE_SYNC_RESP_STATUS);
  const respJsonLen = Atomics.load(wsSync.control, WORKSPACE_SYNC_RESP_JSON_LEN);
  const respDataLen = Atomics.load(wsSync.control, WORKSPACE_SYNC_RESP_DATA_LEN);
  let json = {};
  if (respJsonLen > 0) {
    try {
      json = JSON.parse(textDecoder.decode(wsSync.json.slice(0, respJsonLen)));
    } catch (_) {}
  }
  const data = respDataLen > 0 ? wsSync.data.slice(0, respDataLen) : new Uint8Array(0);
  return {status, json, data};
}

function makeFilestatFromJson(raw) {
  const f = new wasi.Filestat(
    BigInt(raw?.ino || 1),
    Number(raw?.filetype ?? wasi.FILETYPE_REGULAR_FILE),
    BigInt(raw?.size || 0),
  );
  f.dev = BigInt(raw?.dev || 1);
  f.nlink = BigInt(raw?.nlink || 1);
  f.atim = BigInt(raw?.atim || 0);
  f.mtim = BigInt(raw?.mtim || 0);
  f.ctim = BigInt(raw?.ctim || 0);
  return f;
}

class WorkspaceRemoteFd extends Fd {
  constructor(remoteFd, isDir) {
    super();
    this.remoteFd = remoteFd;
    this.isDir = !!isDir;
  }

  fd_close() {
    if (this.remoteFd === ROOT_REMOTE_FD) return wasi.ERRNO_SUCCESS;
    const res = workspaceSyncCall(WsOp.FdClose, {fd: this.remoteFd});
    return res.status;
  }

  fd_fdstat_get() {
    const res = workspaceSyncCall(WsOp.FdFdstatGet, {fd: this.remoteFd});
    if (res.status !== 0) return {ret: res.status, fdstat: null};
    const fdstat = new wasi.Fdstat(
      Number(res.json.filetype ?? (this.isDir ? wasi.FILETYPE_DIRECTORY : wasi.FILETYPE_REGULAR_FILE)),
      Number(res.json.flags ?? 0),
    );
    fdstat.fs_rights_base = BigInt(res.json.rights_base || 0x1fffffffn);
    fdstat.fs_rights_inherited = BigInt(res.json.rights_inheriting || 0x1fffffffn);
    return {ret: 0, fdstat};
  }

  fd_filestat_get() {
    const res = workspaceSyncCall(WsOp.FdFilestatGet, {fd: this.remoteFd});
    if (res.status !== 0) return {ret: res.status, filestat: null};
    return {ret: 0, filestat: makeFilestatFromJson(res.json.filestat || res.json)};
  }

  fd_filestat_set_size(size) {
    const res = workspaceSyncCall(WsOp.FdFilestatSetSize, {
      fd: this.remoteFd,
      size: BigInt(size).toString(),
    });
    return res.status;
  }

  fd_filestat_set_times(atim, mtim, fstFlags) {
    const res = workspaceSyncCall(WsOp.FdFilestatSetTimes, {
      fd: this.remoteFd,
      atim: atim.toString(),
      mtim: mtim.toString(),
      fstFlags,
    });
    return res.status;
  }

  fd_sync() {
    return workspaceSyncCall(WsOp.FdSync, {fd: this.remoteFd}).status;
  }

  fd_datasync() {
    return this.fd_sync();
  }

  fd_allocate(offset, len) {
    return workspaceSyncCall(WsOp.FdAllocate, {
      fd: this.remoteFd,
      offset: BigInt(offset).toString(),
      len: BigInt(len).toString(),
    }).status;
  }

  fd_read(size) {
    const maxChunk = wsSync ? wsSync.data.byteLength : 65536;
    const res = workspaceSyncCall(WsOp.FdRead, {
      fd: this.remoteFd,
      len: Math.min(Number(size), maxChunk),
    });
    if (res.status !== 0) return {ret: res.status, data: new Uint8Array(0)};
    return {ret: 0, data: res.data};
  }

  fd_pread(size, offset) {
    const maxChunk = wsSync ? wsSync.data.byteLength : 65536;
    const res = workspaceSyncCall(WsOp.FdPread, {
      fd: this.remoteFd,
      len: Math.min(Number(size), maxChunk),
      offset: BigInt(offset).toString(),
    });
    if (res.status !== 0) return {ret: res.status, data: new Uint8Array(0)};
    return {ret: 0, data: res.data};
  }

  fd_write(data) {
    const maxChunk = wsSync ? wsSync.data.byteLength : 65536;
    let written = 0;
    while (written < data.byteLength) {
      const slice = data.subarray(written, Math.min(data.byteLength, written + maxChunk));
      const res = workspaceSyncCall(WsOp.FdWrite, {fd: this.remoteFd}, slice);
      if (res.status !== 0) return {ret: res.status, nwritten: written};
      const n = Number(res.json.nwritten ?? slice.byteLength);
      written += n;
      if (n < slice.byteLength) break;
    }
    return {ret: 0, nwritten: written};
  }

  fd_pwrite(data, offset) {
    const maxChunk = wsSync ? wsSync.data.byteLength : 65536;
    let written = 0;
    let cur = BigInt(offset);
    while (written < data.byteLength) {
      const slice = data.subarray(written, Math.min(data.byteLength, written + maxChunk));
      const res = workspaceSyncCall(WsOp.FdPwrite, {fd: this.remoteFd, offset: cur.toString()}, slice);
      if (res.status !== 0) return {ret: res.status, nwritten: written};
      const n = Number(res.json.nwritten ?? slice.byteLength);
      written += n;
      cur += BigInt(n);
      if (n < slice.byteLength) break;
    }
    return {ret: 0, nwritten: written};
  }

  fd_seek(offset, whence) {
    const res = workspaceSyncCall(WsOp.FdSeek, {
      fd: this.remoteFd,
      offset: BigInt(offset).toString(),
      whence,
    });
    if (res.status !== 0) return {ret: res.status, offset: 0n};
    return {ret: 0, offset: BigInt(res.json.offset || 0)};
  }

  fd_tell() {
    const res = workspaceSyncCall(WsOp.FdTell, {fd: this.remoteFd});
    if (res.status !== 0) return {ret: res.status, offset: 0n};
    return {ret: 0, offset: BigInt(res.json.offset || 0)};
  }

  fd_readdir_single(cookie) {
    const res = workspaceSyncCall(WsOp.FdReaddirSingle, {
      fd: this.remoteFd,
      cookie: BigInt(cookie).toString(),
    });
    if (res.status !== 0) return {ret: res.status, dirent: null};
    const d = res.json.dirent || res.json;
    if (!d || d.present === false || !d.name) return {ret: 0, dirent: null};
    return {
      ret: 0,
      dirent: new wasi.Dirent(
        BigInt(d.d_next || 0),
        BigInt(d.d_ino || 1),
        String(d.name || ''),
        Number(d.d_type ?? wasi.FILETYPE_UNKNOWN),
      ),
    };
  }

  path_open(dirflags, path, oflags, fsRightsBase, fsRightsInheriting, fdFlags) {
    const res = workspaceSyncCall(WsOp.PathOpen, {
      dirFd: this.remoteFd,
      dirflags,
      path,
      oflags,
      fdflags: fdFlags,
    });
    if (res.status !== 0) return {ret: res.status, fd_obj: null};
    return {
      ret: 0,
      fd_obj: new WorkspaceRemoteFd(Number(res.json.fd), !!(res.json.isDir ?? res.json.is_dir)),
    };
  }

  path_filestat_get(flags, path) {
    const res = workspaceSyncCall(WsOp.PathFilestatGet, {
      dirFd: this.remoteFd,
      flags,
      path,
    });
    if (res.status !== 0) return {ret: res.status, filestat: null};
    return {ret: 0, filestat: makeFilestatFromJson(res.json.filestat || res.json)};
  }

  path_filestat_set_times(flags, path, atim, mtim, fstFlags) {
    return workspaceSyncCall(WsOp.PathFilestatSetTimes, {
      dirFd: this.remoteFd,
      flags,
      path,
      atim: atim.toString(),
      mtim: mtim.toString(),
      fstFlags,
    }).status;
  }

  path_create_directory(path) {
    return workspaceSyncCall(WsOp.PathCreateDirectory, {dirFd: this.remoteFd, path}).status;
  }

  path_unlink_file(path) {
    return workspaceSyncCall(WsOp.PathUnlinkFile, {dirFd: this.remoteFd, path}).status;
  }

  path_remove_directory(path) {
    return workspaceSyncCall(WsOp.PathRemoveDirectory, {dirFd: this.remoteFd, path}).status;
  }

  path_readlink(path) {
    const res = workspaceSyncCall(WsOp.PathReadlink, {dirFd: this.remoteFd, path});
    if (res.status !== 0) return {ret: res.status, data: null};
    return {ret: 0, data: String(res.json.target || '')};
  }

  path_symlink(oldPath, newPath) {
    return workspaceSyncCall(WsOp.PathSymlink, {
      dirFd: this.remoteFd,
      targetPath: oldPath,
      linkPath: newPath,
    }).status;
  }

  path_rename(oldPath, newFd, newPath) {
    const targetRemoteFd = newFd instanceof WorkspaceRemoteFd ? newFd.remoteFd : ROOT_REMOTE_FD;
    return workspaceSyncCall(WsOp.PathRename, {
      oldDirFd: this.remoteFd,
      oldPath,
      newDirFd: targetRemoteFd,
      newPath,
    }).status;
  }
}

function splitWorkspaceSubpath(path) {
  const clean = String(path || '').replaceAll('\\', '/').replace(/^\/+/, '').replace(/^\.\//, '');
  if (clean === 'workspace' || clean === 'workspace/') return {isWorkspace: true, sub: '.'};
  if (clean.startsWith('workspace/')) {
    const sub = clean.slice('workspace/'.length).replace(/^\/+/, '');
    return {isWorkspace: true, sub: sub || '.'};
  }
  return {isWorkspace: false, sub: clean};
}

class MicrotermRootPreopen extends PreopenDirectory {
  constructor(name, contents, workspaceRootFd) {
    super(name, contents);
    this.workspaceRootFd = workspaceRootFd;
  }

  path_open(dirflags, path, oflags, fsRightsBase, fsRightsInheriting, fdFlags) {
    const hit = splitWorkspaceSubpath(path);
    if (hit.isWorkspace && this.workspaceRootFd) {
      if (hit.sub === '.') {
        return {ret: wasi.ERRNO_SUCCESS, fd_obj: new WorkspaceRemoteFd(ROOT_REMOTE_FD, true)};
      }
      return this.workspaceRootFd.path_open(dirflags, hit.sub, oflags, fsRightsBase, fsRightsInheriting, fdFlags);
    }
    return super.path_open(dirflags, path, oflags, fsRightsBase, fsRightsInheriting, fdFlags);
  }

  path_filestat_get(flags, path) {
    const hit = splitWorkspaceSubpath(path);
    if (hit.isWorkspace && this.workspaceRootFd) {
      return this.workspaceRootFd.path_filestat_get(flags, hit.sub);
    }
    return super.path_filestat_get(flags, path);
  }

  path_filestat_set_times(flags, path, atim, mtim, fstFlags) {
    const hit = splitWorkspaceSubpath(path);
    if (hit.isWorkspace && this.workspaceRootFd) {
      return this.workspaceRootFd.path_filestat_set_times(flags, hit.sub, atim, mtim, fstFlags);
    }
    return super.path_filestat_set_times(flags, path, atim, mtim, fstFlags);
  }

  path_create_directory(path) {
    const hit = splitWorkspaceSubpath(path);
    if (hit.isWorkspace && this.workspaceRootFd) {
      return this.workspaceRootFd.path_create_directory(hit.sub);
    }
    return super.path_create_directory(path);
  }

  path_unlink_file(path) {
    const hit = splitWorkspaceSubpath(path);
    if (hit.isWorkspace && this.workspaceRootFd) {
      return this.workspaceRootFd.path_unlink_file(hit.sub);
    }
    return super.path_unlink_file(path);
  }

  path_remove_directory(path) {
    const hit = splitWorkspaceSubpath(path);
    if (hit.isWorkspace && this.workspaceRootFd) {
      return this.workspaceRootFd.path_remove_directory(hit.sub);
    }
    return super.path_remove_directory(path);
  }

  path_readlink(path) {
    const hit = splitWorkspaceSubpath(path);
    if (hit.isWorkspace && this.workspaceRootFd) {
      return this.workspaceRootFd.path_readlink(hit.sub);
    }
    return super.path_readlink(path);
  }

  path_symlink(oldPath, newPath) {
    const hit = splitWorkspaceSubpath(newPath);
    if (hit.isWorkspace && this.workspaceRootFd) {
      return this.workspaceRootFd.path_symlink(oldPath, hit.sub);
    }
    return super.path_symlink(oldPath, newPath);
  }

  // SimuWeb patch: route rename on /workspace paths to the workspace bridge.
  // Microterm's root preopen did not forward path_rename, so mv/rename fell
  // through to the empty in-memory workspace Directory and returned ENOENT.
  path_rename(oldPath, newFd, newPath) {
    const oldHit = splitWorkspaceSubpath(oldPath);
    const newHit = splitWorkspaceSubpath(newPath);
    if (oldHit.isWorkspace && newHit.isWorkspace && this.workspaceRootFd) {
      return this.workspaceRootFd.path_rename(
        oldHit.sub === '.' ? '' : oldHit.sub,
        newFd,
        newHit.sub === '.' ? '' : newHit.sub,
      );
    }
    return super.path_rename(oldPath, newFd, newPath);
  }
}

// ---------------------------------------------------------------------------
// Pack Chunk Loader (Parallel Brotli fetch + OPFS zero-RAM cache)
// ---------------------------------------------------------------------------
function joinUrl(base, rel) {
  const cleanBase = base.replace(/\/+$/, '');
  const cleanRel = rel.replace(/^\/+/, '');
  return `${cleanBase}/${cleanRel}`;
}

function entryWireBytes(entry) {
  if (!entry) return 0;
  const wire = Number(entry.compressedBytes);
  if (Number.isFinite(wire) && wire > 0) return wire;
  const raw = Number(entry.uncompressedBytes ?? entry.bytes);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function isLocalPackUrl(url) {
  try {
    const parsed = new URL(url, self.location.href);
    const host = parsed.hostname;
    return (
      parsed.origin === self.location.origin &&
      (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.ts.net'))
    );
  } catch (_) {
    return false;
  }
}

async function fetchBufferWithProgress(url, onWireProgress, expectedRaw = 0, expectedWire = 0, cacheMode = 'default') {
  const res = await fetch(url, {mode: 'cors', credentials: 'omit', cache: cacheMode});
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const wireTarget = expectedWire > 0 ? expectedWire : expectedRaw;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    onWireProgress(wireTarget || buf.byteLength);
    return buf;
  }
  const reader = res.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      parts.push(value);
      total += value.byteLength;
      const wireDone =
        expectedRaw > 0 && wireTarget > 0
          ? Math.min(wireTarget, Math.round((total / expectedRaw) * wireTarget))
          : total;
      onWireProgress(wireDone);
    }
  }
  onWireProgress(wireTarget || total);
  const merged = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    merged.set(part, off);
    off += part.byteLength;
  }
  return merged;
}

/**
 * Streams a Brotli-decoded HTTP chunk straight into OPFS SyncAccessHandle in
 * ~64 KiB slices (zero full-chunk JS heap buffering — critical for 50 MiB wire
 * / ~200 MiB raw chunks on iOS Safari Jetsam limits).
 */
async function fetchStreamToOpfs(url, syncHandle, baseOffset, expectedRaw, expectedWire, onWireProgress, cacheMode = 'default') {
  const tFetch0 = performance.now();
  const res = await fetch(url, {mode: 'cors', credentials: 'omit', cache: cacheMode});
  const headersMs = Math.round(performance.now() - tFetch0);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const wireTarget = expectedWire > 0 ? expectedWire : expectedRaw;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    const view = buf.buffer instanceof SharedArrayBuffer ? buf.slice() : buf;
    syncHandle.write(view, {at: baseOffset});
    onWireProgress(wireTarget || buf.byteLength);
    return {written: buf.byteLength, headersMs, streamMs: Math.round(performance.now() - tFetch0) - headersMs, writeCalls: 1};
  }
  const reader = res.body.getReader();
  let rawWritten = 0;
  let writeCalls = 0;
  let opfsWriteMs = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      const view = value.buffer instanceof SharedArrayBuffer ? value.slice() : value;
      const tw0 = performance.now();
      syncHandle.write(view, {at: baseOffset + rawWritten});
      opfsWriteMs += performance.now() - tw0;
      writeCalls += 1;
      rawWritten += view.byteLength;
      const wireDone =
        expectedRaw > 0 && wireTarget > 0
          ? Math.min(wireTarget, Math.round((rawWritten / expectedRaw) * wireTarget))
          : rawWritten;
      onWireProgress(wireDone);
    }
  }
  onWireProgress(wireTarget || rawWritten);
  const totalMs = Math.round(performance.now() - tFetch0);
  return {written: rawWritten, headersMs, streamMs: totalMs - headersMs, opfsWriteMs: Math.round(opfsWriteMs), totalMs, writeCalls};
}

async function createSyncAccessHandleWithRetry(fileHandle, options = undefined, attempts = 80, delayMs = 25) {
  let lastErr = null;
  let openOpts = options;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return openOpts ? await fileHandle.createSyncAccessHandle(openOpts) : await fileHandle.createSyncAccessHandle();
    } catch (err) {
      lastErr = err;
      // Fallback for browsers (e.g. Safari/WebKit) that reject mode options.
      if (openOpts && err && (err.name === 'TypeError' || err.name === 'NotSupportedError' || err.name === 'InvalidStateError')) {
        openOpts = undefined;
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      // Chrome throws NoModificationAllowedError when another worker/tab holds a handle;
      // Safari/WebKit throws InvalidStateError ("The object is in an invalid state.").
      const isLock =
        (err && (err.name === 'NoModificationAllowedError' || err.name === 'InvalidStateError')) ||
        msg.includes('another open Access Handle') ||
        msg.includes('invalid state') ||
        msg.includes('lock');
      if (!isLock || i + 1 >= attempts) throw err;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

async function tryOpenPackCacheDir() {
  try {
    if (!self.navigator?.storage?.getDirectory) return null;
    const root = await self.navigator.storage.getDirectory();
    return await root.getDirectoryHandle('microterm-pack-cache', {create: true});
  } catch (_) {
    return null;
  }
}

async function pruneOldPackVersions(cacheDir, packId, keepFileName, keepMarkerName) {
  try {
    for await (const [name] of cacheDir.entries()) {
      if (name.startsWith(`${packId}-`) && name !== keepFileName && name !== keepMarkerName) {
        await cacheDir.removeEntry(name, {recursive: true}).catch(() => {});
      }
    }
  } catch (_) {}
}

async function loadPackFromManifest(packBaseUrl, manifest, isIOS, skipKernel = false, prefetchedConfig = null, cacheMode = 'default') {
  const chunks = manifest.rootfs?.chunks || [];
  const totalChunks = chunks.length + (skipKernel ? 1 : 2); // config (+ kernel) + rootfs chunks
  const configWireBytes = entryWireBytes(manifest.config);
  const kernelWireBytes = skipKernel ? 0 : entryWireBytes(manifest.kernel);
  const kernelRawBytes = skipKernel ? 0 : Number(manifest.kernel?.uncompressedBytes || kernelWireBytes);
  const isLocal = isLocalPackUrl(packBaseUrl);

  // Report true wire (compressed download) bytes, not uncompressed disk image size.
  const totalBytes =
    configWireBytes +
    kernelWireBytes +
    chunks.reduce((sum, c) => sum + entryWireBytes(c), 0);

  // Slot 0 = config, Slot 1 = kernel, Slots 2..N+1 = rootfs chunks
  const slotLoaded = new Float64Array(chunks.length + 2);
  let loadedChunks = 0;
  let lastProgressAt = 0;

  const currentLoadedBytes = () => {
    let sum = 0;
    for (let i = 0; i < slotLoaded.length; i += 1) sum += slotLoaded[i];
    return sum;
  };

  const emitProgress = (status, force = false, detail = '') => {
    const now = performance.now();
    if (!force && now - lastProgressAt < 80) return;
    lastProgressAt = now;
    const loadedBytes = currentLoadedBytes();
    postMessage({
      type: 'pack-progress',
      status,
      loadedChunks,
      totalChunks,
      loadedBytes: Math.min(loadedBytes, totalBytes || loadedBytes),
      totalBytes,
      isLocal,
      detail,
    });
  };

  const updateSlot = (slotIdx, wireBytes) => {
    slotLoaded[slotIdx] = wireBytes;
    emitProgress('progress');
  };

  emitProgress(
    'start',
    true,
    skipKernel ? `Resuming ${manifest.label || manifest.id}` : `Loading ${manifest.label || manifest.id}`,
  );

  // 1. Fetch config (+ bzImage unless resuming from a snapshot) in parallel
  const tKernel0 = performance.now();
  const [configBytes, kernelBytes] = await Promise.all([
    prefetchedConfig
      ? Promise.resolve(prefetchedConfig).then(buf => {
          slotLoaded[0] = configWireBytes || buf.byteLength;
          loadedChunks += 1;
          return buf;
        })
      : fetchBufferWithProgress(
          joinUrl(packBaseUrl, manifest.config.file),
          wire => updateSlot(0, wire),
          configWireBytes,
          configWireBytes,
          cacheMode,
        ).then(buf => {
          loadedChunks += 1;
          emitProgress('progress', true, 'Loaded VM config');
          return buf;
        }),
    skipKernel
      ? Promise.resolve(null)
      : fetchBufferWithProgress(
          joinUrl(packBaseUrl, manifest.kernel.file),
          wire => updateSlot(1, wire),
          kernelRawBytes,
          kernelWireBytes,
          cacheMode,
        ).then(buf => {
          loadedChunks += 1;
          emitProgress('progress', true, 'Loaded Linux kernel');
          return buf;
        }),
  ]);
  const kernelAndConfigMs = Math.round(performance.now() - tKernel0);
  postDebug('info', 'pack-kernel-loaded', {
    ms: kernelAndConfigMs,
    skipKernel,
    kernelWireBytes,
    kernelRawBytes,
    cacheMode,
  });

  // 2. Compute explicit byte offsets for each chunk (supports variable 50 MiB wire
  //    chunks with explicit `offset` AND legacy fixed-size chunks without `offset`).
  const rootfsTotalBytes = Number(manifest.rootfs.totalBytes);
  const chunkSizeBytes = Number(manifest.rootfs.chunkSizeBytes || 0);
  let runningOffset = 0;
  const chunkOffsets = chunks.map(c => {
    const off =
      typeof c.offset === 'number' && Number.isFinite(c.offset)
        ? c.offset
        : typeof c.index === 'number' && chunkSizeBytes > 0
          ? c.index * chunkSizeBytes
          : runningOffset;
    runningOffset = off + Number(c.uncompressedBytes || 0);
    return off;
  });

  const expectedMarker = `${manifest.version}:${manifest.rootfs.sha256}:${rootfsTotalBytes}`;
  const fileName = `${manifest.id}-${manifest.version}.rootfs.bin`;
  const markerName = `${manifest.id}-${manifest.version}.ready`;

  const cacheDir = await tryOpenPackCacheDir();
  if (cacheDir) {
    try {
      let cachedHit = false;
      try {
        const markerHandle = await cacheDir.getFileHandle(markerName);
        const markerText = await (await markerHandle.getFile()).text();
        if (markerText.trim() === expectedMarker) {
          const existingHandle = await cacheDir.getFileHandle(fileName);
          const syncHandle = await createSyncAccessHandleWithRetry(existingHandle, {mode: 'read-only'});
          if (syncHandle.getSize() === rootfsTotalBytes) {
            opfsRootfsHandle = syncHandle;
            cachedHit = true;
            loadedChunks = totalChunks;
            for (let i = 0; i < chunks.length; i += 1) {
              slotLoaded[i + 2] = entryWireBytes(chunks[i]);
            }
            emitProgress('complete', true, 'Restored rootfs from local cache');
            return {
              configBytes,
              kernelBytes,
              rootfsInode: new OpfsSyncFileInode(syncHandle, rootfsTotalBytes),
              fromCache: true,
            };
          }
          syncHandle.close();
        }
      } catch (_) {
        // Cache miss
      }

      if (!cachedHit) {
        const tOpfsOpen0 = performance.now();
        const fileHandle = await cacheDir.getFileHandle(fileName, {create: true});
        const syncHandle = await createSyncAccessHandleWithRetry(fileHandle);
        try {
          const tTrunc0 = performance.now();
          syncHandle.truncate(rootfsTotalBytes);
          const opfsTruncateMs = Math.round(performance.now() - tTrunc0);
          postDebug('info', 'pack-opfs-prepared', {
            openMs: Math.round(tTrunc0 - tOpfsOpen0),
            truncateMs: opfsTruncateMs,
            rootfsMiB: Math.round(rootfsTotalBytes / 1048576),
            chunks: chunks.length,
            concurrency: isIOS ? 2 : 4,
          });
          const concurrency = isIOS ? 2 : 4;
          let nextIdx = 0;

          const runWorker = async () => {
            while (nextIdx < chunks.length) {
              const i = nextIdx;
              nextIdx += 1;
              const chunk = chunks[i];
              const chunkOffset = chunkOffsets[i];
              const url = joinUrl(packBaseUrl, chunk.file);
              const expectedRaw = Number(chunk.uncompressedBytes || 0);
              const expectedWire = entryWireBytes(chunk);
              const stats = await fetchStreamToOpfs(
                url,
                syncHandle,
                chunkOffset,
                expectedRaw,
                expectedWire,
                wire => updateSlot(i + 2, wire),
                cacheMode,
              );
              if (expectedRaw > 0 && stats.written !== expectedRaw) {
                throw new Error(
                  `Chunk ${chunk.file} size mismatch: expected ${expectedRaw}, got ${stats.written}`,
                );
              }
              postDebug('info', 'pack-chunk-done', {
                index: i,
                file: chunk.file,
                wireMiB: Number((expectedWire / 1048576).toFixed(1)),
                rawMiB: Number((stats.written / 1048576).toFixed(1)),
                headersMs: stats.headersMs,
                streamMs: stats.streamMs,
                opfsWriteMs: stats.opfsWriteMs,
                totalMs: stats.totalMs,
                writeCalls: stats.writeCalls,
              });
              loadedChunks += 1;
              emitProgress('progress', true, `Chunk ${loadedChunks - (skipKernel ? 1 : 2)}/${chunks.length}`);
            }
          };

          await Promise.all(Array.from({length: Math.min(concurrency, chunks.length)}, runWorker));
          const tFlush0 = performance.now();
          syncHandle.flush();
          const flushMs = Math.round(performance.now() - tFlush0);
          postDebug('info', 'pack-opfs-flushed', {flushMs});
          opfsRootfsHandle = syncHandle;

          const markerHandle = await cacheDir.getFileHandle(markerName, {create: true});
          const markerSync = await createSyncAccessHandleWithRetry(markerHandle);
          try {
            const encoded = textEncoder.encode(expectedMarker);
            markerSync.truncate(0);
            markerSync.write(encoded, {at: 0});
            markerSync.flush();
          } finally {
            markerSync.close();
          }
          void pruneOldPackVersions(cacheDir, manifest.id, fileName, markerName);

          emitProgress('complete', true, 'RootFS cached in OPFS');
          return {
            configBytes,
            kernelBytes,
            rootfsInode: new OpfsSyncFileInode(syncHandle, rootfsTotalBytes),
            fromCache: false,
          };
        } catch (err) {
          try { syncHandle.close(); } catch (_) {}
          throw err;
        }
      }
      } catch (opfsErr) {
      postDebug('warn', 'opfs-pack-cache-fallback', {
        name: opfsErr && opfsErr.name ? String(opfsErr.name) : '',
        error: opfsErr instanceof Error ? opfsErr.message : String(opfsErr),
      });
    }
  }

  // 3. Fallback: keep chunks in memory without single contiguous allocation
  const memChunks = new Array(chunks.length);
  const concurrency = isIOS ? 2 : 4;
  let nextIdx = 0;
  const runMemWorker = async () => {
    while (nextIdx < chunks.length) {
      const i = nextIdx;
      nextIdx += 1;
      const chunk = chunks[i];
      const expectedRaw = Number(chunk.uncompressedBytes || 0);
      const expectedWire = entryWireBytes(chunk);
      const bytes = await fetchBufferWithProgress(
        joinUrl(packBaseUrl, chunk.file),
        wire => updateSlot(i + 2, wire),
        expectedRaw,
        expectedWire,
        cacheMode,
      );
      if (expectedRaw > 0 && bytes.byteLength !== expectedRaw) {
        throw new Error(
          `Chunk ${chunk.file} size mismatch: expected ${expectedRaw}, got ${bytes.byteLength}`,
        );
      }
      memChunks[i] = bytes;
      loadedChunks += 1;
      emitProgress('progress', true, `Chunk ${loadedChunks - (skipKernel ? 1 : 2)}/${chunks.length}`);
    }
  };
  await Promise.all(Array.from({length: Math.min(concurrency, chunks.length)}, runMemWorker));
  emitProgress('complete', true, 'RootFS ready in memory');

  return {
    configBytes,
    kernelBytes,
    rootfsInode: new ChunkedMemoryInode(memChunks, chunkOffsets, rootfsTotalBytes),
    fromCache: false,
  };
}

// ---------------------------------------------------------------------------
// WASI Socket Hooks + Fast Poll/Wakeup
// ---------------------------------------------------------------------------
function installSocketHooks(instance, listenfd, connfd) {
  const ERRNO_INVAL = wasi.ERRNO_INVAL;
  const ERRNO_AGAIN = wasi.ERRNO_AGAIN;
  let connfdUsed = false;

  const getMem = () => instance.inst.exports.memory.buffer;

  const origClose = instance.wasiImport.fd_close;
  instance.wasiImport.fd_close = fd => {
    if (fd === connfd) {
      connfdUsed = false;
      return 0;
    }
    return origClose(fd);
  };

  const origFdstat = instance.wasiImport.fd_fdstat_get;
  instance.wasiImport.fd_fdstat_get = (fd, ptr) => {
    if (fd === listenfd || (fd === connfd && connfdUsed)) {
      const view = new DataView(getMem());
      view.setUint8(ptr >>> 0, wasi.FILETYPE_SOCKET_STREAM);
      view.setUint16((ptr >>> 0) + 2, wasi.FDFLAGS_NONBLOCK, true);
      view.setBigUint64((ptr >>> 0) + 8, 0xffffffffn, true);
      view.setBigUint64((ptr >>> 0) + 16, 0xffffffffn, true);
      return 0;
    }
    return origFdstat(fd, ptr);
  };

  const origRead = instance.wasiImport.fd_read;
  instance.wasiImport.fd_read = (fd, iovsPtr, iovsLen, nreadPtr) => {
    if (fd === connfd) {
      return instance.wasiImport.sock_recv(fd, iovsPtr, iovsLen, 0, nreadPtr, 0);
    }
    return origRead(fd, iovsPtr, iovsLen, nreadPtr);
  };

  const origWrite = instance.wasiImport.fd_write;
  instance.wasiImport.fd_write = (fd, iovsPtr, iovsLen, nwrittenPtr) => {
    if (fd === connfd) {
      return instance.wasiImport.sock_send(fd, iovsPtr, iovsLen, 0, nwrittenPtr);
    }
    return origWrite(fd, iovsPtr, iovsLen, nwrittenPtr);
  };

  instance.wasiImport.sock_accept = (fd, _flags, fdPtr) => {
    if (fd !== listenfd || connfdUsed) return ERRNO_INVAL;
    if (!sockAccept()) return ERRNO_AGAIN;
    connfdUsed = true;
    new DataView(getMem()).setUint32(fdPtr >>> 0, connfd, true);
    return 0;
  };

  instance.wasiImport.sock_send = (fd, iovsPtr, iovsLen, _siFlags, nwrittenPtr) => {
    if (fd !== connfd) return ERRNO_INVAL;
    const mem = getMem();
    const view = new DataView(mem);
    const bytes = new Uint8Array(mem);
    let wtotal = 0;
    for (let i = 0; i < (iovsLen >>> 0); i += 1) {
      const ptr = view.getUint32((iovsPtr >>> 0) + i * 8, true);
      const len = view.getUint32((iovsPtr >>> 0) + i * 8 + 4, true);
      if (len === 0) continue;
      const copy = bytes.slice(ptr, ptr + len);
      const ret = sockSend(copy.buffer);
      if (ret === -1) return ERRNO_INVAL;
      if (ret === -2) return ERRNO_AGAIN;
      wtotal += len;
    }
    view.setUint32(nwrittenPtr >>> 0, wtotal, true);
    return 0;
  };

  instance.wasiImport.sock_recv = (fd, iovsPtr, iovsLen, _riFlags, nreadPtr, _roFlagsPtr) => {
    if (fd !== connfd) return ERRNO_INVAL;
    if (!sockIsReadableFast()) return ERRNO_AGAIN;
    const mem = getMem();
    const view = new DataView(mem);
    const bytes = new Uint8Array(mem);
    let nread = 0;
    for (let i = 0; i < (iovsLen >>> 0); i += 1) {
      const ptr = view.getUint32((iovsPtr >>> 0) + i * 8, true);
      const len = view.getUint32((iovsPtr >>> 0) + i * 8 + 4, true);
      if (len === 0) continue;
      const data = sockRecv(len);
      if (data === -1) return ERRNO_INVAL;
      if (data === -2) return ERRNO_AGAIN;
      bytes.set(data, ptr);
      nread += data.byteLength;
      if (data.byteLength < len) break;
    }
    view.setUint32(nreadPtr >>> 0, nread, true);
    return 0;
  };

  instance.wasiImport.sock_shutdown = fd => {
    if (fd === connfd) connfdUsed = false;
    return 0;
  };
}

function wasiNow(clockId) {
  if (clockId === wasi.CLOCKID_REALTIME) {
    return BigInt(Date.now()) * 1000000n;
  }
  return BigInt(Math.round(performance.now() * 1000000));
}

function writePollEvent(view, ptr, userdata, eventType) {
  view.setBigUint64(ptr, userdata, true);
  view.setUint16(ptr + 8, wasi.ERRNO_SUCCESS, true);
  view.setUint8(ptr + 10, eventType);
  view.setUint8(ptr + 11, 0);
  view.setUint32(ptr + 12, 0, true);
  view.setBigUint64(ptr + 16, 0n, true);
  view.setUint16(ptr + 24, 0, true);
  view.setUint16(ptr + 26, 0, true);
  view.setUint32(ptr + 28, 0, true);
}

function installPollOneoff(instance, connfd) {
  instance.wasiImport.poll_oneoff = (subsPtr, eventsPtr, subCount, eventCountPtr) => {
    subsPtr >>>= 0;
    eventsPtr >>>= 0;
    subCount >>>= 0;
    eventCountPtr >>>= 0;
    if (subCount === 0 || !eventCountPtr) return wasi.ERRNO_INVAL;
    const memory = instance.inst?.exports?.memory;
    if (!memory) return wasi.ERRNO_INVAL;

    const view = new DataView(memory.buffer);
    const subSize = 48;
    const eventSize = 32;
    let emitted = 0;

    // First pass: check immediate readiness for stdin / socket / clock
    let clockPtr = 0;
    let clockWaitMs = 0;
    for (let i = 0; i < subCount; i += 1) {
      const ptr = subsPtr + i * subSize;
      const userdata = view.getBigUint64(ptr, true);
      const eventType = view.getUint8(ptr + 8);

      if (eventType === wasi.EVENTTYPE_FD_READ) {
        const fd = view.getInt32(ptr + 16, true);
        if (fd === connfd) {
          if (sockIsReadableFast()) {
            writePollEvent(view, eventsPtr + emitted * eventSize, userdata, eventType);
            emitted += 1;
          }
          continue;
        }
        const fdObj = instance.fds[fd];
        if (fdObj && (!fdObj.fd_read_ready || fdObj.fd_read_ready())) {
          writePollEvent(view, eventsPtr + emitted * eventSize, userdata, eventType);
          emitted += 1;
        }
        continue;
      }

      if (eventType === wasi.EVENTTYPE_FD_WRITE) {
        writePollEvent(view, eventsPtr + emitted * eventSize, userdata, eventType);
        emitted += 1;
        continue;
      }

      if (eventType === wasi.EVENTTYPE_CLOCK) {
        const clockId = view.getUint32(ptr + 16, true);
        const timeout = view.getBigUint64(ptr + 24, true);
        const flags = view.getUint16(ptr + 40, true);
        const abs = (flags & wasi.SUBCLOCKFLAGS_SUBSCRIPTION_CLOCK_ABSTIME) !== 0;
        const now = wasiNow(clockId);
        const deadline = abs ? timeout : now + timeout;
        const diffNs = deadline > now ? deadline - now : 0n;
        const ms = Number((diffNs + 999999n) / 1000000n);
        if (ms <= 0) {
          writePollEvent(view, eventsPtr + emitted * eventSize, userdata, eventType);
          emitted += 1;
        } else if (!clockPtr || ms < clockWaitMs) {
          clockPtr = ptr;
          clockWaitMs = Math.min(ms, 200);
        }
        continue;
      }

      return wasi.ERRNO_INVAL;
    }

    // If nothing ready yet and a clock was requested, wait on stdin write index so
    // keystrokes wake the VM instantaneously while respecting the clock deadline.
    if (emitted === 0 && clockPtr) {
      if (stdinFd && stdinFd.ctrl) {
        const writeIdx = Atomics.load(stdinFd.ctrl, 1);
        Atomics.wait(stdinFd.ctrl, 1, writeIdx, Math.min(clockWaitMs, 15));
      } else if (typeof SharedArrayBuffer === 'function' && typeof Atomics.wait === 'function') {
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(sleeper, 0, 0, Math.min(clockWaitMs, 15));
      }

      // Re-check ready fds and fire clock
      for (let i = 0; i < subCount; i += 1) {
        const ptr = subsPtr + i * subSize;
        const userdata = view.getBigUint64(ptr, true);
        const eventType = view.getUint8(ptr + 8);
        if (eventType === wasi.EVENTTYPE_FD_READ) {
          const fd = view.getInt32(ptr + 16, true);
          if (fd === connfd && sockIsReadableFast()) {
            writePollEvent(view, eventsPtr + emitted * eventSize, userdata, eventType);
            emitted += 1;
          } else if (fd === 0 && stdinFd && stdinFd.fd_read_ready()) {
            writePollEvent(view, eventsPtr + emitted * eventSize, userdata, eventType);
            emitted += 1;
          }
        } else if (eventType === wasi.EVENTTYPE_CLOCK) {
          writePollEvent(view, eventsPtr + emitted * eventSize, userdata, eventType);
          emitted += 1;
        }
      }
    }

    view.setUint32(eventCountPtr, emitted, true);
    return wasi.ERRNO_SUCCESS;
  };
}

// ---------------------------------------------------------------------------
// SMP Secondary CPU Workers
// ---------------------------------------------------------------------------
function parseSmpCount(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if ((arg === '-smp' || arg === '--smp') && i + 1 < args.length) {
      const n = parseInt(args[i + 1], 10);
      if (Number.isFinite(n) && n >= 1) return Math.min(n, 64);
    } else if (arg.startsWith('-smp=') || arg.startsWith('--smp=')) {
      const n = parseInt(arg.slice(arg.indexOf('=') + 1), 10);
      if (Number.isFinite(n) && n >= 1) return Math.min(n, 64);
    }
  }
  return 1;
}

function stopCpuWorkers(mailbox) {
  if (mailbox) {
    for (let cpu = 1; cpu < 64; cpu += 1) {
      const slot = cpu * 4;
      if (Atomics.compareExchange(mailbox, slot, 0, 2) === 0) {
        Atomics.notify(mailbox, slot, 1);
      }
    }
  }
  for (const w of cpuWorkers) {
    try { w.terminate(); } catch (_) {}
  }
  cpuWorkers = [];
}

function cleanupResources(mailbox) {
  stopCpuWorkers(mailbox);
  if (opfsSnapBinHandle) {
    try { opfsSnapBinHandle.flush(); opfsSnapBinHandle.close(); } catch (_) {}
    opfsSnapBinHandle = null;
  }
  if (opfsSnapMetaHandle) {
    try { opfsSnapMetaHandle.flush(); opfsSnapMetaHandle.close(); } catch (_) {}
    opfsSnapMetaHandle = null;
  }
  if (opfsRootfsHandle) {
    try { opfsRootfsHandle.close(); } catch (_) {}
    opfsRootfsHandle = null;
  }
  if (opfsDiskPort && opfsDiskCtrl) {
    try {
      Atomics.store(opfsDiskCtrl, 1, DISK_OP_CLOSE);
      Atomics.store(opfsDiskCtrl, 0, 1);
      opfsDiskPort.postMessage({type: 'op'});
      Atomics.wait(opfsDiskCtrl, 0, 1, 500);
      opfsDiskPort.close();
    } catch (_) {}
    opfsDiskPort = null;
    opfsDiskCtrl = null;
    opfsDiskInode = null;
  }
}

function readDiskWriteGen() {
  if (!opfsDiskCtrl || opfsDiskCtrl.length < 8) return 0;
  const hi = Atomics.load(opfsDiskCtrl, 7) >>> 0;
  const lo = Atomics.load(opfsDiskCtrl, 6) >>> 0;
  return hi * 4294967296 + lo;
}

function readOpenChannelsFromCtrl() {
  if (!opfsDiskCtrl || opfsDiskCtrl.length < 10) return [];
  const lo = Atomics.load(opfsDiskCtrl, 8) >>> 0;
  const hi = Atomics.load(opfsDiskCtrl, 9) >>> 0;
  const out = [];
  for (let i = 0; i < 32; i += 1) {
    if ((lo & (1 << i)) !== 0) out.push(64 + i);
  }
  for (let i = 0; i < 32; i += 1) {
    if ((hi & (1 << i)) !== 0) out.push(96 + i);
  }
  return out;
}

function clearSnapshotSync() {
  try {
    if (opfsSnapMetaHandle) {
      opfsSnapMetaHandle.truncate(0);
      opfsSnapMetaHandle.flush();
    }
  } catch (_) {}
  try {
    if (opfsSnapBinHandle) {
      opfsSnapBinHandle.truncate(0);
      opfsSnapBinHandle.flush();
    }
  } catch (_) {}
}

function writeSnapshotMetaSync(meta) {
  if (!opfsSnapMetaHandle) return false;
  try {
    const encoded = textEncoder.encode(JSON.stringify(meta) + '\n');
    opfsSnapMetaHandle.truncate(0);
    opfsSnapMetaHandle.write(encoded, {at: 0});
    opfsSnapMetaHandle.flush();
    return true;
  } catch (_) {
    return false;
  }
}

async function tryOpenSnapshotHandles(packId) {
  if (!self.navigator?.storage?.getDirectory) return null;
  try {
    const root = await self.navigator.storage.getDirectory();
    const snapsRoot = await root.getDirectoryHandle('microterm-snapshots', {create: true});
    const dir = await snapsRoot.getDirectoryHandle(String(packId || 'default'), {create: true});
    const binFh = await dir.getFileHandle('snapshot.bin', {create: true});
    const metaFh = await dir.getFileHandle('snapshot.json', {create: true});
    const [binHandle, metaHandle] = await Promise.all([
      createSyncAccessHandleWithRetry(binFh, {mode: 'readwrite-unsafe'}),
      createSyncAccessHandleWithRetry(metaFh, {mode: 'readwrite-unsafe'}),
    ]);
    let meta = null;
    try {
      const metaSize = metaHandle.getSize();
      if (metaSize > 2 && metaSize < 64 * 1024) {
        const raw = new Uint8Array(metaSize);
        const n = metaHandle.read(raw, {at: 0});
        meta = JSON.parse(textDecoder.decode(raw.subarray(0, n)));
      }
    } catch (_) {
      meta = null;
    }
    opfsSnapBinHandle = binHandle;
    opfsSnapMetaHandle = metaHandle;
    return {binHandle, metaHandle, meta, binSize: binHandle.getSize()};
  } catch (err) {
    postDebug('warn', 'opfs-snapshot-disabled', {
      name: err && err.name ? String(err.name) : '',
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function handleSnapshotAckSync(status) {
  if (status === 0 && opfsSnapBinHandle && opfsSnapMetaHandle && snapshotMetaTemplate) {
    // Runs synchronously inside WASI fd_write while all SMP cores are paused in main.zig!
    if (opfsDiskInode) {
      opfsDiskInode.flush();
    }
    const diskWriteGen = readDiskWriteGen();
    const openChannels = readOpenChannelsFromCtrl();
    const snapshotBytes = opfsSnapBinHandle.getSize();
    const meta = {
      ...snapshotMetaTemplate,
      diskWriteGen,
      openChannels,
      snapshotBytes,
      savedAt: Date.now(),
    };
    const ok = snapshotBytes > 4096 && writeSnapshotMetaSync(meta);
    postMessage({
      type: 'snapshot-saved',
      ok,
      diskWriteGen,
      openChannels,
      snapshotBytes,
    });
    postDebug('info', 'snapshot-saved', {
      ok,
      diskWriteGen,
      openChannels,
      snapshotMiB: Number((snapshotBytes / (1024 * 1024)).toFixed(1)),
    });
    return;
  }
  clearSnapshotSync();
  postMessage({type: 'snapshot-saved', ok: false, status});
  postDebug('warn', 'snapshot-save-failed', {status});
}

function processStdoutForSnapshotAck(bytes) {
  // Fast path: most stdout chunks are MTMUX1|D|... without any '|S|' ack.
  let hasRecSep = false;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0x1e || snapStdoutBuf.length > 0) {
      hasRecSep = true;
      break;
    }
  }
  if (!hasRecSep) return;
  snapStdoutBuf += snapTextDecoder.decode(bytes, {stream: true});
  let nl = snapStdoutBuf.indexOf('\n');
  while (nl !== -1) {
    const line = snapStdoutBuf.slice(0, nl).replace(/\r$/, '');
    snapStdoutBuf = snapStdoutBuf.slice(nl + 1);
    const idx = line.indexOf('\x1eMTMUX1|S|');
    if (idx !== -1) {
      const statusText = line.slice(idx + '\x1eMTMUX1|S|'.length).split('|')[0];
      const status = Number.parseInt(statusText, 10);
      handleSnapshotAckSync(Number.isFinite(status) ? status : -1);
    }
    nl = snapStdoutBuf.indexOf('\n');
  }
  if (snapStdoutBuf.length > 4096) {
    snapStdoutBuf = snapStdoutBuf.slice(-1024);
  }
}

function attachMainThreadDataDisk(dataDisk) {
  if (!dataDisk || !dataDisk.ctrlSab || !dataDisk.payloadSab || !dataDisk.opPort || !dataDisk.sizeBytes) {
    return null;
  }
  const ctrl = new Int32Array(dataDisk.ctrlSab);
  const payload = new Uint8Array(dataDisk.payloadSab);
  dataDisk.opPort.start();
  opfsDiskPort = dataDisk.opPort;
  opfsDiskCtrl = ctrl;
  opfsDiskInode = new OpfsSparseDiskInode(dataDisk.opPort, ctrl, payload, dataDisk.sizeBytes);
  return opfsDiskInode;
}

function patchVmConfig(configBytes, guestRamMiB, includeDataDisk, includeWorkspaceShare) {
  let text = textDecoder.decode(configBytes);
  if (guestRamMiB > 0) {
    text = text.replace(/memory_size:\s*\d+/i, `memory_size: ${guestRamMiB}`);
  }
  const extras = [];
  if (includeDataDisk && !/\bdrive1\s*:/.test(text)) {
    extras.push('    drive1: { file: "data.img" },');
  }
  // SimuWeb patch: the /workspace share is bridged to the host workspace tree
  // through workspace-http-worker.js. Use the `none` security model so TinyARM
  // keeps permissions on the host files instead of writing its attach-model
  // `.tinyarm-9p-meta/workspace-mode-v1.txt` metadata db into the host repo.
  if (includeWorkspaceShare && !/\bfs2\s*:/.test(text)) {
    extras.push('    fs2: { security_model: "none", uid: 1000, gid: 1000 },');
  }
  if (extras.length) {
    const closeIdx = text.lastIndexOf('}');
    if (closeIdx !== -1) {
      text = `${text.slice(0, closeIdx)}${extras.join('\n')}\n${text.slice(closeIdx)}`;
    }
  }
  return textEncoder.encode(text);
}

function resolveDesktopGuestRamMiB(grantedWasmMiB) {
  const devMem = Number(self.navigator?.deviceMemory || 0);
  const desired = devMem > 0 && devMem <= 4 ? 1024 : 2048;
  if (grantedWasmMiB >= 3072) return Math.min(desired, 2048);
  if (grantedWasmMiB >= 2048) return Math.min(desired, 1024);
  if (grantedWasmMiB >= 1024) return 512;
  return 0;
}

function resolveIOSGuestRamMiB(grantedWasmMiB) {
  // iPhone Safari caps SharedArrayBuffer/Wasm linear memory around 512-1024 MiB
  // before Jetsam. Allocate 384 MiB when 1024 MiB Wasm memory is granted, and
  // 320 MiB at 512 MiB so Bun/Node/Claude standalone executables have headroom.
  if (grantedWasmMiB >= 1024) return 384;
  return 320;
}

async function preSpawnCpuWorkers(wasmModule, memory, smpCount, jitEnabled, jitStats, maxTouchPoints) {
  const mailboxSab = new SharedArrayBuffer(64 * 16);
  const mailbox = new Int32Array(mailboxSab);
  if (smpCount <= 1) {
    return {mailboxSab, mailbox};
  }
  const readyPromises = [];
  for (let cpuIndex = 1; cpuIndex < smpCount; cpuIndex += 1) {
    const worker = new Worker('./microterm-cpu-worker.js' + VERSION);
    cpuWorkers.push(worker);
    readyPromises.push(
      new Promise((resolve, reject) => {
        worker.onmessage = ev => {
          const m = ev.data || {};
          if (m.type === 'ready') {
            resolve();
          } else if (m.type === 'stdout' || m.type === 'stderr') {
            postMessage({type: m.type, buffer: m.buffer}, [m.buffer]);
          } else if (m.type === 'cpu-error') {
            postBytes('stderr', textEncoder.encode(`[cpu${m.cpuIndex}] ${m.detail}\n`));
          }
        };
        worker.onerror = err => reject(new Error(`cpu${cpuIndex} worker failed: ${err.message || err}`));
        worker.postMessage({
          type: 'init',
          module: wasmModule,
          memory,
          cpuIndex,
          mailboxSab,
          jitEnabled,
          jitStats,
          bootTimeOriginMs: performance.timeOrigin,
          maxTouchPoints,
        });
      }),
    );
  }
  await Promise.all(readyPromises);
  return {mailboxSab, mailbox};
}

function allocateSharedWasmMemory(isIOS, maxMemoryPages) {
  if (typeof SharedArrayBuffer === 'undefined') {
    throw new Error('SharedArrayBuffer unavailable: page must be cross-origin isolated (COOP/COEP).');
  }
  const caps = isIOS
    ? [16384, 8192]
    : Number.isFinite(maxMemoryPages)
      ? [Math.max(512, Math.min(65536, maxMemoryPages | 0)), 32768, 16384, 8192]
      : [65536, 49152, 32768, 16384, 8192];
  for (const cap of caps) {
    try {
      const memory = new WebAssembly.Memory({initial: 512, maximum: cap, shared: true});
      const grantedWasmMiB = Math.floor((cap * 64) / 1024);
      return {memory, grantedWasmMiB};
    } catch (_) {}
  }
  throw new Error('Failed to allocate shared WebAssembly.Memory');
}

async function compileWasmWithTag(wasmUrl, cacheMode = 'default') {
  const res = await fetch(wasmUrl, {cache: cacheMode});
  if (!res.ok) throw new Error(`Failed to fetch tinyarm.wasm: HTTP ${res.status}`);
  const cl = res.headers.get('content-length') || '';
  const etag = res.headers.get('etag') || '';
  const lm = res.headers.get('last-modified') || '';
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (typeof WebAssembly.compileStreaming === 'function' && contentType.includes('application/wasm')) {
    const wasmModule = await WebAssembly.compileStreaming(res);
    const wasmTag = etag || `${cl}:${lm}` || 'streaming';
    return {wasmModule, wasmTag};
  }
  const buf = await res.arrayBuffer();
  const wasmModule = await WebAssembly.compile(buf);
  const wasmTag = etag || String(buf.byteLength);
  return {wasmModule, wasmTag};
}

// ---------------------------------------------------------------------------
// Main Boot Entry
// ---------------------------------------------------------------------------
async function boot(message) {
  initSocketBridge(message.socketBuffer || null);
  initWorkspaceBridge(message.workspaceSync || null);

  const cacheMode = message.bypassHttpCache ? 'reload' : 'default';
  const tBoot0 = performance.now();
  postStatus('loading-wasm', 'Loading TinyARM Wasm+JIT emulator...');
  let wasmMs = 0;
  let snapOpenMs = 0;
  const wasmFetch = compileWasmWithTag(message.wasmUrl || '/tinyarm/tinyarm.wasm', cacheMode).then(res => {
    wasmMs = Math.round(performance.now() - tBoot0);
    return res;
  });

  const dataDiskInode = attachMainThreadDataDisk(message.dataDisk || null);
  const packId = message.manifest?.id || 'default';
  const snapStorePromise = (message.snapshotsEnabled !== false
    ? tryOpenSnapshotHandles(packId)
    : Promise.resolve(null)
  ).then(res => {
    snapOpenMs = Math.round(performance.now() - tBoot0);
    return res;
  });

  // Start fetching the tiny ~300B VM config in parallel with Wasm compilation & OPFS handles.
  const configPrefetch = message.manifest?.config?.file
    ? fetchBufferWithProgress(joinUrl(message.packBaseUrl, message.manifest.config.file), () => {}, 0, 0, cacheMode).catch(() => null)
    : Promise.resolve(null);

  const [{wasmModule, wasmTag}, snapStore, prefetchedConfig] = await Promise.all([
    wasmFetch,
    snapStorePromise,
    configPrefetch,
  ]);

  const moduleImports = WebAssembly.Module.imports(wasmModule);
  const importsMemory = moduleImports.some(
    i => i.module === 'env' && i.name === 'memory' && i.kind === 'memory',
  );

  // Probe shared WebAssembly.Memory first so guest memory_size fits safely inside
  // the browser's granted linear memory ceiling (leaves headroom for Wasm heap/JIT).
  let memory = null;
  let grantedWasmMiB = 0;
  if (importsMemory) {
    const alloc = allocateSharedWasmMemory(!!message.isIOS, message.maxMemoryPages);
    memory = alloc.memory;
    grantedWasmMiB = alloc.grantedWasmMiB;
  }

  const baseArgs = ['tinyarm', ...(message.args || [])];
  const env = [...(message.env || [])];
  if (message.enableNet && !baseArgs.some(a => a.startsWith('--net') || a === '-net')) {
    baseArgs.push(`--net=socket=listenfd=${SOCKET_LISTEN_FD}`);
    if (message.mac) {
      baseArgs.push('--mac', message.mac);
    }
  }

  const smpCount = parseSmpCount(baseArgs);
  const jitEnabled = message.jitEnabled !== false && !baseArgs.includes('-no-jit') && !baseArgs.includes('--no-jit');
  const jitStats = env.some(e => e.startsWith('TINYARM_JIT_STATS='));
  const guestRamMiB = message.isIOS
    ? resolveIOSGuestRamMiB(grantedWasmMiB)
    : resolveDesktopGuestRamMiB(grantedWasmMiB);
  const effectiveGuestRamMiB = guestRamMiB || Number(message.manifest?.vmMemoryMb || 512);
  const dataDiskSizeBytes = dataDiskInode ? dataDiskInode.size : 0;
  const currentDiskGen = readDiskWriteGen();

  snapshotMetaTemplate = {
    version: 2,
    packId,
    packVersion: message.manifest?.version || '',
    smpCores: smpCount,
    guestRamMiB: effectiveGuestRamMiB,
    dataDiskSizeBytes,
    enableNet: !!message.enableNet,
    hasWorkspace: !!wsSync,
    mac: message.mac || '',
    wasmTag,
  };

  const snapMeta = snapStore?.meta || null;
  let canResumeSnapshot = Boolean(
    snapStore &&
      snapMeta &&
      snapStore.binSize > 4096 &&
      snapMeta.version === 2 &&
      snapMeta.packId === snapshotMetaTemplate.packId &&
      snapMeta.packVersion === snapshotMetaTemplate.packVersion &&
      snapMeta.smpCores === snapshotMetaTemplate.smpCores &&
      snapMeta.guestRamMiB === snapshotMetaTemplate.guestRamMiB &&
      snapMeta.dataDiskSizeBytes === snapshotMetaTemplate.dataDiskSizeBytes &&
      snapMeta.enableNet === snapshotMetaTemplate.enableNet &&
      snapMeta.hasWorkspace === snapshotMetaTemplate.hasWorkspace &&
      snapMeta.mac === snapshotMetaTemplate.mac &&
      snapMeta.wasmTag === snapshotMetaTemplate.wasmTag &&
      snapMeta.diskWriteGen === currentDiskGen,
  );

  if (snapMeta && !canResumeSnapshot) {
    postDebug('info', 'snapshot-skip', {
      savedGen: snapMeta.diskWriteGen,
      currentDiskGen,
      savedPack: snapMeta.packVersion,
      currentPack: snapshotMetaTemplate.packVersion,
      savedCores: snapMeta.smpCores,
      currentCores: smpCount,
      savedRam: snapMeta.guestRamMiB,
      currentRam: effectiveGuestRamMiB,
      savedWasmTag: snapMeta.wasmTag,
      currentWasmTag: wasmTag,
    });
  }

  const tPack0 = performance.now();
  const pack = await loadPackFromManifest(
    message.packBaseUrl,
    message.manifest,
    !!message.isIOS,
    canResumeSnapshot,
    prefetchedConfig,
    cacheMode,
  );
  const packMs = Math.round(performance.now() - tPack0);
  if (!pack.fromCache) {
    canResumeSnapshot = false;
  }
  if (!canResumeSnapshot && !pack.kernelBytes) {
    pack.kernelBytes = await fetchBufferWithProgress(
      joinUrl(message.packBaseUrl, message.manifest.kernel.file),
      () => {},
    );
  }

  const effectiveConfigBytes = patchVmConfig(pack.configBytes, guestRamMiB, !!dataDiskInode, !!wsSync);
  const snapBinInode = snapStore ? new OpfsSnapshotFileInode(snapStore.binHandle) : null;

  const runOnce = async (useSnapshot, activeMemory) => {
    postStatus(
      'mounting',
      useSnapshot
        ? 'Restoring VM snapshot from OPFS...'
        : 'Mounting boot pack, data disk, and workspace...',
    );

    const packContents = new Map();
    packContents.set('config', new File(effectiveConfigBytes, {readonly: true}));
    packContents.set(
      'bzImage',
      pack.kernelBytes
        ? new File(pack.kernelBytes, {readonly: true})
        : new StatOnlyFileInode(message.manifest?.kernel?.uncompressedBytes || 0),
    );
    packContents.set('rootfs.bin', pack.rootfsInode);
    if (dataDiskInode) {
      packContents.set('data.img', dataDiskInode);
    }

    const rootContents = new Map();
    rootContents.set('pack', new Directory(packContents));
    if (snapBinInode) {
      const snapContents = new Map();
      snapContents.set('snapshot.bin', snapBinInode);
      rootContents.set('snap', new Directory(snapContents));
    }
    if (wsSync) {
      rootContents.set('workspace', new Directory(new Map()));
    }

    stdinFd = new StdinFd(message.stdinBuffer || null);
    let sawOutput = false;
    snapStdoutBuf = '';
    const stdout = new ConsoleStdout(bytes => {
      if (bytes.byteLength > 0) sawOutput = true;
      processStdoutForSnapshotAck(bytes);
      postBytes('stdout', bytes);
    });
    const stderr = new ConsoleStdout(bytes => postBytes('stderr', bytes));

    const workspaceRootFd = wsSync ? new WorkspaceRemoteFd(ROOT_REMOTE_FD, true) : null;
    const fds = [];
    fds[0] = stdinFd;
    fds[1] = stdout;
    fds[2] = stderr;
    fds[3] = new MicrotermRootPreopen('/', rootContents, workspaceRootFd);
    fds[SOCKET_LISTEN_FD] = new ReservedSocketFd();
    fds[SOCKET_CONN_FD] = new ReservedSocketFd();

    const args = useSnapshot ? [...baseArgs, '-snapshot', '/snap/snapshot.bin'] : [...baseArgs];
    const wasiInstance = new WASI(args, env, fds, {debug: !!message.wasiDebug});
    installPollOneoff(wasiInstance, SOCKET_CONN_FD);
    if (message.enableNet) {
      installSocketHooks(wasiInstance, SOCKET_LISTEN_FD, SOCKET_CONN_FD);
    }

    let mailbox = null;
    let jitHost = null;
    const importObj = {
      wasi_snapshot_preview1: wasiInstance.wasiImport,
    };

    let spawnMs = 0;
    if (importsMemory) {
      importObj.env = {memory: activeMemory};

      if (smpCount > 1) {
        postStatus('spawning', `Starting ${smpCount} CPU worker cores...`);
      }
      const tSpawn0 = performance.now();
      // Only the page knows it: Safari hides maxTouchPoints from workers, and the JIT tells an
      // iPad that poses as a Mac by it.
      const maxTouchPoints = Number(message.maxTouchPoints) || 0;
      const spawned = await preSpawnCpuWorkers(
        wasmModule,
        activeMemory,
        smpCount,
        jitEnabled,
        jitStats,
        maxTouchPoints,
      );
      spawnMs = Math.round(performance.now() - tSpawn0);
      mailbox = spawned.mailbox;

      if (typeof TinyArmJitHost === 'function') {
        jitHost = new TinyArmJitHost({memory: activeMemory, cpuIndex: 0, enabled: jitEnabled, maxTouchPoints});
      }

      importObj.tinyarm_host = {
        tinyarm_wasm_spawn_cpu(cpuIndex, arg, stackTop) {
          if (!mailbox || cpuIndex < 1 || cpuIndex >= smpCount) return -1;
          const slot = cpuIndex * 4;
          Atomics.store(mailbox, slot + 1, arg | 0);
          Atomics.store(mailbox, slot + 2, stackTop | 0);
          Atomics.store(mailbox, slot, 1);
          Atomics.notify(mailbox, slot, 1);
          return cpuIndex | 0;
        },
        ...(jitHost ? jitHost.imports() : {}),
      };
    }

    postStatus(
      'booting',
      useSnapshot
        ? `Resuming ${message.manifest?.label || 'Linux'} snapshot (${smpCount}c)...`
        : `Booting ${message.manifest?.label || 'Linux'} (${smpCount}c${jitEnabled ? ', JIT' : ''})...`,
    );
    const tInst0 = performance.now();
    const wasmInstance = await WebAssembly.instantiate(wasmModule, importObj);
    const instantiateMs = Math.round(performance.now() - tInst0);
    if (jitHost) {
      jitHost.bind(wasmInstance);
    }

    const startInstance =
      activeMemory && !wasmInstance.exports.memory
        ? {exports: {...wasmInstance.exports, memory: activeMemory}}
        : wasmInstance;

    postDebug('info', 'vm-start', {
      args,
      smpCount,
      jitEnabled,
      fromCache: pack.fromCache,
      resumedFromSnapshot: useSnapshot,
      snapshotOpenChannels: useSnapshot ? (snapMeta?.openChannels || []) : [],
      grantedWasmMiB,
      guestRamMiB: effectiveGuestRamMiB,
      dataDiskMiB: dataDiskInode ? Math.round(dataDiskInode.size / (1024 * 1024)) : 0,
      net: !!message.enableNet,
      workspace: !!wsSync,
      timingsMs: {
        wasm: wasmMs,
        snapOpen: snapOpenMs,
        pack: packMs,
        spawn: spawnMs,
        instantiate: instantiateMs,
        preStart: Math.round(performance.now() - tBoot0),
      },
    });

    postMessage({
      type: 'vm-boot-mode',
      resumedFromSnapshot: useSnapshot,
      openChannels: useSnapshot ? (snapMeta?.openChannels || []) : [],
      diskWriteGen: currentDiskGen,
      snapshotsAvailable: Boolean(snapBinInode),
    });

    postStatus('running', `Running ${message.manifest?.label || 'Linux'}`);
    let code = 0;
    try {
      code = wasiInstance.start(startInstance);
    } finally {
      if (jitStats && jitHost) {
        postBytes('stderr', textEncoder.encode(jitHost.summary() + '\n'));
        if (cpuWorkers.length > 0) {
          await new Promise(r => setTimeout(r, 20));
        }
      }
      stopCpuWorkers(mailbox);
    }
    return {code, sawOutput};
  };

  let finalCode = 0;
  try {
    if (canResumeSnapshot) {
      const res = await runOnce(true, memory);
      finalCode = res.code;
      if (res.code !== 0 && !res.sawOutput) {
        postDebug('warn', 'snapshot-resume-fallback', {exitCode: res.code});
        clearSnapshotSync();
        if (!pack.kernelBytes) {
          pack.kernelBytes = await fetchBufferWithProgress(
            joinUrl(message.packBaseUrl, message.manifest.kernel.file),
            () => {},
          );
        }
        const freshMem = importsMemory
          ? allocateSharedWasmMemory(!!message.isIOS, message.maxMemoryPages).memory
          : null;
        const cold = await runOnce(false, freshMem);
        finalCode = cold.code;
      }
    } else {
      const cold = await runOnce(false, memory);
      finalCode = cold.code;
    }
  } finally {
    cleanupResources(null);
  }
  postStatus('exit', `VM exited with status ${finalCode}`, finalCode);
}

self.onmessage = event => {
  const message = event.data || {};
  if (message.type === 'stdin-bytes') {
    if (stdinFd) stdinFd.pushBytes(new Uint8Array(message.buffer || new ArrayBuffer(0)));
    return;
  }
  if (message.type !== 'boot') return;
  if (started) {
    postStatus('error', 'Worker already started');
    return;
  }
  started = true;
  boot(message).catch(error => {
    cleanupResources(null);
    postStatus('error', error && error.stack ? error.stack : String(error));
  });
};

function postBytes(type, bytes) {
  const copy = new Uint8Array(bytes);
  postMessage({type, buffer: copy.buffer}, [copy.buffer]);
}

function postStatus(status, detail, code) {
  postMessage({type: 'status', status, detail, code});
}

function postDebug(level, event, details) {
  postMessage({type: 'worker-debug', level, event, details: details || {}});
}
