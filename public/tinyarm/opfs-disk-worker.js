/* Microterm Lazy 8 MiB Extent OPFS Sparse Block Disk Worker (drive1 /dev/vdb)
 *
 * Uses lazy 8 MiB OPFS extent files (e0, e1, ...) via FileSystemSyncAccessHandle:
 *  - Zero JS heap RAM used for disk storage
 *  - Never pre-truncates a single huge file (Chromium charges storage quota by file length)
 *  - Unwritten extents do not exist and read as zeros instantaneously
 *  - All-zero writes to missing extents stay sparse
 *  - Bounded LRU SyncAccessHandle pool (8 handles on iOS, 32 on desktop)
 */

const EXTENT_BYTES = 8 * 1024 * 1024;
const IO_SCRATCH_BYTES = 256 * 1024;
const CTRL_STATE = 0; // 0=idle, 1=pending, 2=ok, 3=error
const CTRL_OP = 1; // 1=read, 2=write, 3=flush, 4=close
const CTRL_OFF_LO = 2;
const CTRL_OFF_HI = 3;
const CTRL_LEN = 4;
const CTRL_DONE = 5;
const CTRL_GEN_LO = 6;
const CTRL_GEN_HI = 7;

const OP_READ = 1;
const OP_WRITE = 2;
const OP_FLUSH = 3;
const OP_CLOSE = 4;

let ctrl = null;
let payload = null;
// Non-shared scratch buffer for FileSystemSyncAccessHandle.read/write
// (Safari/WebKit rejects SharedArrayBuffer-backed views in SyncAccessHandle I/O).
const ioScratch = new Uint8Array(IO_SCRATCH_BYTES);
let diskDir = null;
let diskPackId = 'default';
let diskSizeBytes = 0;
let diskSeeded = false;
let diskWriteGen = 0;
let metaDirty = false;
let maxOpenHandles = 32;

const existingExtents = new Set();
// LRU map: extentIndex -> { handle: FileSystemSyncAccessHandle, dirty: boolean }
const openHandles = new Map();
let opChain = Promise.resolve();
let flushTimer = null;

function publishWriteGen() {
  if (!ctrl || ctrl.length <= CTRL_GEN_HI) return;
  const lo = diskWriteGen >>> 0;
  const hi = Math.floor(diskWriteGen / 4294967296) >>> 0;
  Atomics.store(ctrl, CTRL_GEN_HI, hi | 0);
  Atomics.store(ctrl, CTRL_GEN_LO, lo | 0);
}

function scheduleFlush() {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    opChain = opChain.then(async () => {
      try {
        flushDirtyHandles();
        if (metaDirty) {
          await writeMeta(diskSizeBytes);
        }
      } catch (_) {}
    });
  }, 1000);
}

function isAllZero(bytes) {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

async function createSyncAccessHandleWithRetry(fileHandle, options = {mode: 'readwrite-unsafe'}, attempts = 80, delayMs = 25) {
  let lastErr = null;
  let openOpts = options;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return openOpts ? await fileHandle.createSyncAccessHandle(openOpts) : await fileHandle.createSyncAccessHandle();
    } catch (err) {
      lastErr = err;
      if (openOpts && err && (err.name === 'TypeError' || err.name === 'NotSupportedError' || err.name === 'InvalidStateError')) {
        openOpts = undefined;
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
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

async function openExtent(extIdx, create) {
  const cached = openHandles.get(extIdx);
  if (cached) {
    openHandles.delete(extIdx);
    openHandles.set(extIdx, cached);
    return cached;
  }

  while (openHandles.size >= maxOpenHandles) {
    const oldestKey = openHandles.keys().next().value;
    const oldest = openHandles.get(oldestKey);
    openHandles.delete(oldestKey);
    try {
      if (oldest.dirty) oldest.handle.flush();
      oldest.handle.close();
    } catch (_) {}
  }

  const name = `e${extIdx}`;
  const fh = await diskDir.getFileHandle(name, {create});
  const handle = await createSyncAccessHandleWithRetry(fh);
  const entry = {handle, dirty: false};
  openHandles.set(extIdx, entry);
  if (create) existingExtents.add(extIdx);
  return entry;
}

function flushDirtyHandles() {
  for (const entry of openHandles.values()) {
    if (entry.dirty) {
      entry.handle.flush();
      entry.dirty = false;
    }
  }
}

function closeAllHandles() {
  for (const entry of openHandles.values()) {
    try {
      if (entry.dirty) entry.handle.flush();
      entry.handle.close();
    } catch (_) {}
  }
  openHandles.clear();
}

async function doRead(offset, len) {
  let remaining = Math.min(len, Math.max(0, diskSizeBytes - offset));
  let cur = offset;
  let pos = 0;

  while (remaining > 0) {
    const extIdx = Math.floor(cur / EXTENT_BYTES);
    const inExt = cur - extIdx * EXTENT_BYTES;
    const take = Math.min(remaining, EXTENT_BYTES - inExt);

    if (!existingExtents.has(extIdx)) {
      payload.fill(0, pos, pos + take);
    } else {
      const entry = await openExtent(extIdx, false);
      let extDone = 0;
      while (extDone < take) {
        const piece = Math.min(take - extDone, ioScratch.byteLength);
        const view = ioScratch.subarray(0, piece);
        const n = entry.handle.read(view, {at: inExt + extDone});
        if (n > 0) {
          payload.set(view.subarray(0, n), pos + extDone);
        }
        if (n < piece) {
          payload.fill(0, pos + extDone + n, pos + take);
          break;
        }
        extDone += n;
      }
    }

    cur += take;
    pos += take;
    remaining -= take;
  }

  if (pos < len) {
    payload.fill(0, pos, len);
  }
  return pos;
}

async function writeRawRange(offset, bytes) {
  let remaining = Math.min(bytes.byteLength, Math.max(0, diskSizeBytes - offset));
  let cur = offset;
  let pos = 0;

  while (remaining > 0) {
    const extIdx = Math.floor(cur / EXTENT_BYTES);
    const inExt = cur - extIdx * EXTENT_BYTES;
    const take = Math.min(remaining, EXTENT_BYTES - inExt);
    const slice = bytes.subarray(pos, pos + take);

    if (existingExtents.has(extIdx) || !isAllZero(slice)) {
      const entry = await openExtent(extIdx, true);
      let extDone = 0;
      while (extDone < take) {
        const piece = Math.min(take - extDone, ioScratch.byteLength);
        const view = ioScratch.subarray(0, piece);
        view.set(bytes.subarray(pos + extDone, pos + extDone + piece));
        entry.handle.write(view, {at: inExt + extDone});
        extDone += piece;
      }
      entry.dirty = true;
    }

    cur += take;
    pos += take;
    remaining -= take;
  }
  return pos;
}

async function seedExt4Template(templateUrl) {
  if (!templateUrl) return false;
  const resp = await fetch(templateUrl);
  if (!resp.ok) return false;
  let buf = await resp.arrayBuffer();
  let bytes = new Uint8Array(buf);
  // Some servers/CDNs serve .gz with Content-Encoding: gzip (browser auto-decompresses);
  // others serve raw gzip bytes (magic 1f 8b) which we decompress via DecompressionStream.
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') return false;
    buf = await new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).arrayBuffer();
    bytes = new Uint8Array(buf);
  }
  if (bytes.byteLength < 24) return false;
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic !== 'MTSPARSE') return false;
  const view = new DataView(buf);
  const version = view.getUint32(8, true);
  const virtualSize = Number(view.getBigUint64(12, true));
  const chunkCount = view.getUint32(20, true);
  if (version !== 1 || virtualSize <= 0 || diskSizeBytes < virtualSize) return false;

  let cursor = 24;
  for (let i = 0; i < chunkCount; i += 1) {
    if (cursor + 12 > bytes.byteLength) return false;
    const offset = Number(view.getBigUint64(cursor, true));
    const len = view.getUint32(cursor + 8, true);
    cursor += 12;
    if (cursor + len > bytes.byteLength || offset + len > virtualSize) return false;
    await writeRawRange(offset, bytes.subarray(cursor, cursor + len));
    cursor += len;
  }
  flushDirtyHandles();
  return true;
}

async function doWrite(offset, len) {
  let remaining = Math.min(len, Math.max(0, diskSizeBytes - offset));
  let cur = offset;
  let pos = 0;
  let wroteAny = false;

  while (remaining > 0) {
    const extIdx = Math.floor(cur / EXTENT_BYTES);
    const inExt = cur - extIdx * EXTENT_BYTES;
    const take = Math.min(remaining, EXTENT_BYTES - inExt);
    const slice = payload.subarray(pos, pos + take);

    if (existingExtents.has(extIdx) || !isAllZero(slice)) {
      const entry = await openExtent(extIdx, true);
      let extDone = 0;
      while (extDone < take) {
        const piece = Math.min(take - extDone, ioScratch.byteLength);
        const view = ioScratch.subarray(0, piece);
        view.set(payload.subarray(pos + extDone, pos + extDone + piece));
        entry.handle.write(view, {at: inExt + extDone});
        extDone += piece;
      }
      entry.dirty = true;
      wroteAny = true;
      scheduleFlush();
    }

    cur += take;
    pos += take;
    remaining -= take;
  }

  if (wroteAny) {
    diskWriteGen += 1;
    metaDirty = true;
    publishWriteGen();
  }

  return pos;
}

async function handlePendingOp() {
  if (!ctrl || !payload || !diskDir) return;
  if (Atomics.load(ctrl, CTRL_STATE) !== 1) return;

  const op = Atomics.load(ctrl, CTRL_OP);
  const offLo = Atomics.load(ctrl, CTRL_OFF_LO) >>> 0;
  const offHi = Atomics.load(ctrl, CTRL_OFF_HI) >>> 0;
  const offset = offHi * 4294967296 + offLo;
  const len = Atomics.load(ctrl, CTRL_LEN) >>> 0;

  try {
    let done = 0;
    if (op === OP_READ) {
      done = await doRead(offset, Math.min(len, payload.byteLength));
    } else if (op === OP_WRITE) {
      done = await doWrite(offset, Math.min(len, payload.byteLength));
    } else if (op === OP_FLUSH) {
      flushDirtyHandles();
      if (metaDirty) {
        await writeMeta(diskSizeBytes);
      }
    } else if (op === OP_CLOSE) {
      flushDirtyHandles();
      if (metaDirty) {
        await writeMeta(diskSizeBytes);
      }
      closeAllHandles();
    }
    publishWriteGen();
    Atomics.store(ctrl, CTRL_DONE, done | 0);
    Atomics.store(ctrl, CTRL_STATE, 2);
  } catch (err) {
    postMessage({
      type: 'io-error',
      op,
      offset,
      len,
      error: err instanceof Error ? err.message : String(err),
    });
    Atomics.store(ctrl, CTRL_DONE, 0);
    Atomics.store(ctrl, CTRL_STATE, 3);
  }
  Atomics.notify(ctrl, CTRL_STATE, 1);
}

async function writeMeta(sizeBytes) {
  const fh = await diskDir.getFileHandle('meta.json', {create: true});
  const handle = await createSyncAccessHandleWithRetry(fh);
  try {
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        version: 2,
        extentBytes: EXTENT_BYTES,
        sizeBytes,
        seeded: diskSeeded,
        writeGen: diskWriteGen,
      }) + '\n',
    );
    handle.truncate(0);
    handle.write(bytes, {at: 0});
    handle.flush();
    metaDirty = false;
  } finally {
    handle.close();
  }
}

async function initDisk(msg) {
  ctrl = new Int32Array(msg.ctrlSab);
  payload = new Uint8Array(msg.payloadSab);
  maxOpenHandles = msg.isIOS ? 8 : 32;
  diskPackId = String(msg.packId || 'default');

  const root = await self.navigator.storage.getDirectory();
  const disksRoot = await root.getDirectoryHandle('microterm-disks', {create: true});
  diskDir = await disksRoot.getDirectoryHandle(diskPackId, {create: true});

  let existingSize = 0;
  diskSeeded = false;
  diskWriteGen = 0;
  metaDirty = false;
  try {
    const metaFh = await diskDir.getFileHandle('meta.json');
    const raw = await (await metaFh.getFile()).text();
    const parsed = JSON.parse(raw);
    if (typeof parsed.sizeBytes === 'number' && parsed.sizeBytes >= EXTENT_BYTES) {
      existingSize = parsed.sizeBytes;
    }
    if (typeof parsed.seeded === 'boolean') {
      diskSeeded = parsed.seeded;
    }
    if (typeof parsed.writeGen === 'number' && Number.isFinite(parsed.writeGen) && parsed.writeGen >= 0) {
      diskWriteGen = Math.floor(parsed.writeGen);
    }
  } catch (_) {
    // New disk
  }

  const reqSize = Math.max(
    EXTENT_BYTES,
    Math.floor((Number(msg.targetBytes) || 0) / EXTENT_BYTES) * EXTENT_BYTES,
  );
  // Persistent ext4 disk can grow online via resize2fs, never shrink.
  diskSizeBytes = Math.max(existingSize, reqSize);

  existingExtents.clear();
  for await (const [name] of diskDir.entries()) {
    if (name.startsWith('e')) {
      const idx = Number.parseInt(name.slice(1), 10);
      if (Number.isFinite(idx) && idx >= 0 && `e${idx}` === name) {
        existingExtents.add(idx);
      }
    }
  }

  let seededNow = false;
  if (existingExtents.size === 0 && !diskSeeded && msg.templateUrl) {
    try {
      seededNow = await seedExt4Template(msg.templateUrl);
      if (seededNow) {
        diskSeeded = true;
      }
    } catch (_) {
      // Fallback: guest init will run mke2fs natively on first boot.
    }
  }

  if (diskSizeBytes !== existingSize || seededNow) {
    await writeMeta(diskSizeBytes);
  }
  publishWriteGen();

  postMessage({
    type: 'ready',
    sizeBytes: diskSizeBytes,
    existingExtents: existingExtents.size,
    seeded: diskSeeded,
    seededNow,
    writeGen: diskWriteGen,
  });
}

async function wipeDisk() {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  closeAllHandles();
  existingExtents.clear();
  diskSeeded = false;
  diskWriteGen = 0;
  metaDirty = false;
  publishWriteGen();
  if (diskDir) {
    const names = [];
    for await (const [name] of diskDir.entries()) {
      names.push(name);
    }
    for (const name of names) {
      await diskDir.removeEntry(name, {recursive: true}).catch(() => {});
    }
  }
  // Also purge any cached VM snapshot for this pack so reboot starts completely fresh.
  try {
    const root = await self.navigator.storage.getDirectory();
    const snapsRoot = await root.getDirectoryHandle('microterm-snapshots');
    await snapsRoot.removeEntry(diskPackId, {recursive: true}).catch(() => {});
  } catch (_) {}
  postMessage({type: 'wiped'});
}

self.onmessage = event => {
  const msg = event.data || {};
  if (msg.type === 'init') {
    if (msg.opPort) {
      msg.opPort.onmessage = () => {
        opChain = opChain.then(() => handlePendingOp());
      };
      msg.opPort.start();
    }
    opChain = opChain
      .then(() => initDisk(msg))
      .catch(err => {
        postMessage({
          type: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return;
  }
  if (msg.type === 'op') {
    opChain = opChain.then(() => handlePendingOp());
    return;
  }
  if (msg.type === 'close') {
    opChain = opChain.then(async () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      flushDirtyHandles();
      if (metaDirty && diskDir) {
        await writeMeta(diskSizeBytes).catch(() => {});
      }
      closeAllHandles();
      postMessage({type: 'closed'});
    });
    return;
  }
  if (msg.type === 'wipe') {
    opChain = opChain
      .then(() => wipeDisk())
      .catch(err => {
        postMessage({
          type: 'wipe-error',
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
};
