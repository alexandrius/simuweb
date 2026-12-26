// Browser-native TinyARM guest runtime for SimuWeb (migration prototype).
//
// Boots the prebuilt TinyARM AArch64 Linux image pack inside a browser Worker
// (Microterm's TinyARM Wasm+SMP+JIT worker), with:
//   - persistent OPFS ext4 data disk + chunked rootfs pack cached in OPFS
//   - live full-machine snapshots saved/resumed in OPFS
//   - multiport virtio-console PTY channels (MTMUX1 framing)
//   - /workspace bridged synchronously to SimuWeb's host workspace tree
//     (`/fs/*`) through a SAB RPC worker
//
// SimuWeb's existing iOS simulator stack (unkernel Darlingserver/SimuWebHost,
// m2w WebGPU vsock, SimFramebuffer ring) still lives on `live.html`; TinyARM
// has no AF_VSOCK/virtio-gpu/custom shared-memory device equivalents yet. See
// docs/TINYARM_MIGRATION.md.

const MUX_RS = '\x1e';
const MUX_PREFIX = 'MTMUX1';
const CONTROL_CHANNEL = 1;
const PORT_CHANNEL_BASE = 64;
const MAX_PORTS = 64;
const RESIZE_DEBOUNCE_MS = 30;
const INPUT_CHUNK_BYTES = 8 * 1024;
const STDIN_RING_BYTES = 256 * 1024;
const WORKSPACE_SYNC_WORDS = 8;
const WORKSPACE_SYNC_JSON_BYTES = 128 * 1024;
const WORKSPACE_SYNC_DATA_BYTES = 4 * 1024 * 1024;

const hexDigit = (n) => (n < 10 ? 0x30 + n : 0x61 + n - 10);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function hexToBytes(hex) {
  const len = Math.floor(hex.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    const hi = Number.parseInt(hex[i * 2], 16);
    const lo = Number.parseInt(hex[i * 2 + 1], 16);
    if (Number.isNaN(hi) || Number.isNaN(lo)) return out.subarray(0, i);
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function randomMac() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  bytes[0] = (bytes[0] & 0xfe) | 0x02;
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(':');
}

function getOrCreateMac(packId) {
  const key = `simuweb:tinyarm:mac:${packId}`;
  try {
    const existing = localStorage.getItem(key);
    if (existing && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(existing)) return existing.toLowerCase();
    const mac = randomMac();
    localStorage.setItem(key, mac);
    return mac;
  } catch {
    return randomMac();
  }
}

function computeDataDiskTargetBytes() {
  // OPFS extents are sparse; 1 GiB is plenty for a terminal/workspace session
  // without charging quota up front.
  return 1024 * 1024 * 1024;
}

export async function fetchTinyArmManifest({ packId = 'alpine-arm64', packBase = null, log = () => {} } = {}) {
  let base = packBase;
  if (!base) base = `/tinyarm-packs/${packId}`;
  const baseAbs = new URL(base, location.href).href.replace(/\/+$/, '');
  const local = baseAbs.startsWith(location.origin) && baseAbs.includes('/tinyarm-packs/');
  try {
    const res = await fetch(`${baseAbs}/manifest.json`, { cache: 'no-store', mode: 'cors', credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) throw new Error('manifest endpoint returned HTML');
    const manifest = await res.json();
    if (!manifest || !manifest.rootfs || !Array.isArray(manifest.rootfs.chunks)) {
      throw new Error('invalid TinyARM pack manifest');
    }
    return { packBaseUrl: baseAbs, manifest };
  } catch (err) {
    if (local && !packBase) {
      const cdn = `https://cdn.microterm.dev/packs/${packId}`;
      log(`[tinyarm] local pack unavailable (${err?.message || err}); trying ${cdn}`);
      const res = await fetch(`${cdn}/manifest.json`, { cache: 'no-store', mode: 'cors', credentials: 'omit' });
      if (!res.ok) throw new Error(`TinyARM pack ${packId}: local missing and CDN HTTP ${res.status}`);
      const manifest = await res.json();
      return { packBaseUrl: cdn, manifest };
    }
    throw new Error(`TinyARM pack ${packId} at ${baseAbs}: ${err?.message || err}`);
  }
}

export class TinyArmVm {
  constructor(options = {}) {
    this.options = options;
    this.packId = options.packId || 'alpine-arm64';
    this.packBase = options.packBase || null;
    this.smpCores = Math.max(1, Math.min(Number(options.smpCores) || 2, 8));
    this.jitEnabled = options.jitEnabled !== false;
    this.enableNet = !!options.enableNet;
    this.enableWorkspace = options.workspace !== false;
    this.snapshotsEnabled = options.snapshotsEnabled !== false;
    this.mac = this.enableNet ? getOrCreateMac(this.packId) : '';
    this.log = options.onLog || (() => {});
    this.onDebug = options.onDebug || null;

    this.worker = null;
    this.workspaceWorker = null;
    this.diskWorker = null;
    this.manifest = null;
    this.packBaseUrl = '';
    this.stdinSab = null;
    this.stdinCtrl = null;
    this.stdinData = null;
    this.pendingFrames = [];
    this.stdinFlushTimer = null;
    this.workspaceSync = null;
    this.diskCtrl = null;
    this.dataDisk = null;
    this.diskWriteTimer = null;

    this.started = false;
    this.disposed = false;
    this.multiportMode = true;
    this.ctlReady = false;
    this.bootOutputSeen = false;
    this.resumedFromSnapshot = false;
    this.awaitingResumeAck = false;
    this.resumeFallbackTimer = null;
    this.resumePendingCloses = new Set();
    this.snapshotsAvailable = false;
    this.snapshotInFlight = false;
    this.snapshotTimer = null;
    this.snapshotAckTimer = null;
    this.lastSnapshottedDiskGen = -1;
    this.lastObservedDiskGen = -1;
    this.lastDiskGenChangeAt = 0;
    this.safeMode = '';

    this.muxLineBuffer = '';
    this.ctlLineBuffer = '';
    this.pane = null;
    this.channelOwners = new Map();
    this.nextChannelIndex = 0;
    this.resizeTimers = new Map();
    this.pendingBytes = new Map();
    this.pendingBootScript = options.bootScript || '';
    this.maxMemoryPages = options.maxMemoryPages || 32768;
  }

  state() {
    return {
      packId: this.packId,
      packVersion: this.manifest?.version || '',
      smpCores: this.smpCores,
      jitEnabled: this.jitEnabled,
      ctlReady: this.ctlReady,
      resumedFromSnapshot: this.resumedFromSnapshot,
      snapshotsAvailable: this.snapshotsAvailable,
      snapshotInFlight: this.snapshotInFlight,
      diskWriteGen: this.readDiskWriteGen(),
      platform: this.manifest?.label || '',
    };
  }

  async start() {
    if (this.started) return;
    if (typeof SharedArrayBuffer === 'undefined' || !globalThis.crossOriginIsolated) {
      throw new Error('SharedArrayBuffer requires HTTPS or localhost with COOP/COEP headers');
    }
    this.started = true;

    this.options.onStatus?.('manifest', `Fetching ${this.packId} manifest...`);
    const { packBaseUrl, manifest } = await fetchTinyArmManifest({
      packId: this.packId,
      packBase: this.packBase,
      log: this.log,
    });
    if (this.disposed) return;
    this.packBaseUrl = packBaseUrl;
    this.manifest = manifest;
    if ((manifest.vmPorts ?? 0) > 0) this.multiportMode = true;

    // 1. Stdin ring buffer (MTMUX1 input frames from page -> worker).
    this.stdinSab = new SharedArrayBuffer(8 + STDIN_RING_BYTES);
    this.stdinCtrl = new Int32Array(this.stdinSab, 0, 2);
    this.stdinData = new Uint8Array(this.stdinSab, 8);

    // 2. Workspace sync bridge (/workspace -> host workspace via /fs/*).
    if (this.enableWorkspace) {
      try {
        const control = new SharedArrayBuffer(WORKSPACE_SYNC_WORDS * 4);
        const json = new SharedArrayBuffer(WORKSPACE_SYNC_JSON_BYTES);
        const data = new SharedArrayBuffer(WORKSPACE_SYNC_DATA_BYTES);
        const channel = new MessageChannel();
        const fsWorker = new Worker('/tinyarm/workspace-http-worker.js', { name: 'tinyarm-workspace' });
        this.workspaceWorker = fsWorker;
        fsWorker.onmessage = (ev) => {
          const msg = ev.data || {};
          if (msg.type === 'workspace:debug') {
            if (msg.level === 'debug') this.onDebug?.({ level: 'debug', event: `workspace:${msg.event}`, details: msg.details });
            if (msg.level === 'error' || msg.level === 'warn' || (this.options.traceWorkspace && msg.level === 'debug')) {
              this.log(`[workspace] ${msg.event} ${JSON.stringify(msg.details || {})}`);
            }
          }
        };
        fsWorker.onerror = (err) => this.log(`[workspace] worker error: ${err.message || err}`);
        fsWorker.postMessage(
          { type: 'workspace-fs:init', version: 1, control, json, data, syncPort: channel.port1 },
          [channel.port1],
        );
        this.workspaceSync = { control, json, data, syncPort: channel.port2 };
      } catch (err) {
        this.log(`[workspace] init failed: ${err?.message || err}`);
      }
    }

    // 3. Persistent sparse ext4 data disk in OPFS (drive1 -> /home, data disk).
    let dataDisk = null;
    try {
      const targetBytes = computeDataDiskTargetBytes();
      if (typeof navigator.storage?.getDirectory === 'function') {
        const ctrlSab = new SharedArrayBuffer(64);
        const payloadSab = new SharedArrayBuffer(2 * 1024 * 1024);
        const diskChan = new MessageChannel();
        const diskWorker = new Worker('/tinyarm/opfs-disk-worker.js', { name: 'tinyarm-disk' });
        this.diskWorker = diskWorker;
        this.diskCtrl = new Int32Array(ctrlSab);
        const templateUrl = new URL('/tinyarm/microterm-ext4-template.mtsparse.gz', location.href).href;
        const ready = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('OPFS data disk init timed out')), 15000);
          diskWorker.onmessage = (ev) => {
            const m = ev.data || {};
            if (m.type === 'ready') {
              clearTimeout(timer);
              resolve({
                sizeBytes: Number(m.sizeBytes) || targetBytes,
                seededNow: !!m.seededNow,
                writeGen: Number(m.writeGen) || 0,
              });
            } else if (m.type === 'error') {
              clearTimeout(timer);
              reject(new Error(m.error || 'OPFS data disk init failed'));
            } else if (m.type === 'io-error') {
              this.log(`[disk] io-error op=${m.op} off=${m.offset} len=${m.len}: ${m.error}`);
            }
          };
          diskWorker.onerror = (err) => {
            clearTimeout(timer);
            reject(new Error(err.message || 'OPFS data disk worker failed'));
          };
          diskWorker.postMessage({
            type: 'init',
            packId: this.packId,
            targetBytes,
            isIOS: false,
            templateUrl,
            ctrlSab,
            payloadSab,
            opPort: diskChan.port1,
          }, [diskChan.port1]);
        });
        if (this.disposed) return;
        this.log(`[disk] OPFS data disk ready: ${Math.round(ready.sizeBytes / 1048576)} MiB${ready.seededNow ? ' (seeded)' : ''}`);
        dataDisk = { ctrlSab, payloadSab, sizeBytes: ready.sizeBytes, opPort: diskChan.port2 };
        this.dataDisk = dataDisk;
      }
    } catch (err) {
      this.log(`[disk] persistent data disk unavailable: ${err?.message || err}`);
      if (this.diskWorker) {
        this.diskWorker.terminate();
        this.diskWorker = null;
      }
      this.diskCtrl = null;
    }
    if (this.disposed) return;

    // 4. TinyARM VM worker.
    const vmWorker = new Worker('/tinyarm/microterm-worker.js?v=simuweb-tinyarm-1', { name: 'tinyarm-vm' });
    this.worker = vmWorker;
    vmWorker.onmessage = (event) => this.handleWorkerMessage(event);
    vmWorker.onerror = (err) => {
      const message = err.message || 'TinyARM worker crashed';
      this.log(`[tinyarm] worker error: ${message}`);
      this.options.onError?.(message);
    };

    const args = ['-config', '/pack/config', '-console-channel', '1'];
    if (this.smpCores > 1) args.push('-smp', String(this.smpCores));
    if (!this.jitEnabled) args.push('-no-jit');

    const env = [];
    const transfer = [];
    if (this.workspaceSync) transfer.push(this.workspaceSync.syncPort);
    if (dataDisk) transfer.push(dataDisk.opPort);

    const wasmUrl = new URL('/tinyarm/tinyarm.wasm?v=simuweb-tinyarm-1', location.href).href;
    this.log(`[tinyarm] booting ${manifest.label || manifest.id} (${this.smpCores}c, jit=${this.jitEnabled}, net=${this.enableNet}, workspace=${!!this.workspaceSync})`);
    vmWorker.postMessage({
      type: 'boot',
      wasmUrl,
      packBaseUrl,
      manifest,
      args,
      env,
      bootScript: '',
      mac: this.mac,
      enableNet: this.enableNet,
      jitEnabled: this.jitEnabled,
      wasiDebug: false,
      isIOS: false,
      maxTouchPoints: navigator.maxTouchPoints || 0,
      maxMemoryPages: this.maxMemoryPages,
      stdinBuffer: this.stdinSab,
      socketBuffer: this.enableNet ? new SharedArrayBuffer(16 + 128 * 1024) : null,
      workspaceSync: this.workspaceSync,
      dataDisk,
      snapshotsEnabled: this.snapshotsEnabled,
    }, transfer);
  }

  handleWorkerMessage(event) {
    if (this.disposed) return;
    const msg = event.data || {};
    switch (msg.type) {
      case 'stdout': {
        if (msg.buffer) this.consumeStdout(new Uint8Array(msg.buffer));
        return;
      }
      case 'stderr': {
        const text = textDecoder.decode(new Uint8Array(msg.buffer || new ArrayBuffer(0)));
        if (text.trim()) this.log(`[tinyarm:stderr] ${text.trim()}`);
        return;
      }
      case 'pack-progress': {
        this.options.onProgress?.({
          status: msg.status,
          loadedChunks: msg.loadedChunks,
          totalChunks: msg.totalChunks,
          loadedBytes: msg.loadedBytes,
          totalBytes: msg.totalBytes,
          isLocal: msg.isLocal,
          detail: msg.detail,
        });
        return;
      }
      case 'status': {
        const detail = msg.detail || msg.status;
        this.options.onStatus?.(msg.status, detail, msg.code);
        if (msg.status === 'error') this.options.onError?.(detail);
        if (msg.status === 'exit') {
          this.log(`[tinyarm] VM exited with status ${msg.code}`);
        }
        return;
      }
      case 'vm-boot-mode': {
        this.snapshotsAvailable = !!msg.snapshotsAvailable;
        this.handleVmBootMode(
          !!msg.resumedFromSnapshot,
          Array.isArray(msg.openChannels) ? msg.openChannels : [],
          typeof msg.diskWriteGen === 'number' ? msg.diskWriteGen : 0,
        );
        return;
      }
      case 'snapshot-saved': {
        this.snapshotInFlight = false;
        if (this.snapshotAckTimer) {
          clearTimeout(this.snapshotAckTimer);
          this.snapshotAckTimer = null;
        }
        if (msg.ok && typeof msg.diskWriteGen === 'number') {
          this.lastSnapshottedDiskGen = msg.diskWriteGen;
          this.log(`[snapshot] saved ${Math.round((msg.snapshotBytes || 0) / 1048576)} MiB (diskGen=${msg.diskWriteGen})`);
        } else {
          this.snapshotsAvailable = false;
          this.log(`[snapshot] save failed (status=${msg.status})`);
        }
        this.options.onSnapshot?.(msg);
        return;
      }
      case 'worker-debug': {
        if (msg.event === 'vm-start' && msg.details) {
          this.log(`[tinyarm] vm-start args=${(msg.details.args || []).join(' ')} ram=${msg.details.guestRamMiB}MiB fromCache=${msg.details.fromCache} resumed=${msg.details.resumedFromSnapshot} timings=${JSON.stringify(msg.details.timingsMs || {})}`);
        } else if (msg.event === 'snapshot-saved') {
          this.log(`[snapshot] ${JSON.stringify(msg.details || {})}`);
        } else if (msg.level === 'warn' || msg.level === 'error') {
          this.log(`[tinyarm:${msg.level}] ${msg.event} ${JSON.stringify(msg.details || {})}`);
        }
        this.onDebug?.(msg);
        return;
      }
      default:
        return;
    }
  }

  consumeStdout(bytes) {
    this.muxLineBuffer += textDecoder.decode(bytes, { stream: true });
    let nl = this.muxLineBuffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.muxLineBuffer.slice(0, nl).replace(/\r$/, '');
      this.muxLineBuffer = this.muxLineBuffer.slice(nl + 1);
      this.handleMuxLine(line);
      nl = this.muxLineBuffer.indexOf('\n');
    }
    if (this.muxLineBuffer.length > 1024 * 1024) this.muxLineBuffer = '';
  }

  handleMuxLine(line) {
    if (line.startsWith(`${MUX_RS}${MUX_PREFIX}|S|`)) return;
    const prefix = `${MUX_RS}${MUX_PREFIX}|D|`;
    if (!line.startsWith(prefix)) {
      if (line.trim()) this.log(`[mux] ${line.slice(0, 240)}`);
      return;
    }
    const rest = line.slice(prefix.length);
    const sep = rest.indexOf('|');
    if (sep < 0) return;
    const channel = Number.parseInt(rest.slice(0, sep), 10);
    if (!Number.isFinite(channel) || channel < 0) return;
    const payload = hexToBytes(rest.slice(sep + 1));
    if (payload.byteLength === 0) return;
    if (channel === CONTROL_CHANNEL) {
      this.consumeControlBytes(payload);
      return;
    }
    if (channel >= PORT_CHANNEL_BASE || !this.multiportMode) {
      if (!this.bootOutputSeen) {
        this.bootOutputSeen = true;
        this.options.onFirstOutput?.();
      }
    }
    this.deliverToPane(channel, payload);
  }

  consumeControlBytes(bytes) {
    this.ctlLineBuffer += textDecoder.decode(bytes, { stream: true });
    let nl = this.ctlLineBuffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.ctlLineBuffer.slice(0, nl).trim();
      this.ctlLineBuffer = this.ctlLineBuffer.slice(nl + 1);
      if (line) this.handleControlLine(line);
      nl = this.ctlLineBuffer.indexOf('\n');
    }
    if (this.ctlLineBuffer.length > 64 * 1024) this.ctlLineBuffer = '';
  }

  handleControlLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const kind = typeof msg.t === 'string' ? msg.t : '';

    if (kind === 'ready') {
      if (typeof msg.safeMode === 'string' && msg.safeMode.trim()) {
        this.safeMode = msg.safeMode.trim();
        this.options.onSafeMode?.(this.safeMode);
      }
      if (this.awaitingResumeAck) {
        if (this.resumePendingCloses.size === 0) {
          this.finishResumeAndOpenPanes();
        }
        return;
      }
      if (!this.ctlReady) {
        this.ctlReady = true;
        this.options.onStatus?.('ctl-ready', 'Starting shell...');
        if (!this.safeMode) this.startSnapshotWatcher();
      }
      this.ensurePaneOpen();
      return;
    }
    if (kind === 'resumed') {
      if (this.awaitingResumeAck) this.finishResumeAndOpenPanes();
      return;
    }
    if (kind === 'closed') {
      const ch = typeof msg.ch === 'number' ? msg.ch : -1;
      if (ch >= 0 && (!this.pane || this.pane.channel !== ch)) {
        this.channelOwners.delete(ch);
        this.publishOpenChannelsMask();
        return;
      }
      if (this.awaitingResumeAck) {
        this.resumePendingCloses.delete(ch);
        if (this.resumePendingCloses.size === 0) this.finishResumeAndOpenPanes();
      }
      return;
    }
    if (kind === 'opened') {
      if (this.pane && msg.ch === this.pane.channel && !this.pane.workspaceInputSent) {
        this.pane.workspaceInputSent = true;
        // microterm-ctl starts login shells in /home/user; SimuWeb's terminal
        // workspace is /workspace, so put the fresh shell there as soon as its
        // PTY is open (the input queues behind the login profile/fastfetch).
        if (this.enableWorkspace) this.sendInputBytes(this.pane.channel, textEncoder.encode('cd /workspace\r'));
      }
      this.options.onControl?.(msg);
      return;
    }
    if (kind === 'exit' || kind === 'error') {
      if (kind === 'error') this.log(`[ctl] error ${JSON.stringify(msg)}`);
      this.options.onControl?.(msg);
    }
  }

  handleVmBootMode(resumedFromSnapshot, openChannels, diskWriteGen) {
    this.resumedFromSnapshot = resumedFromSnapshot;
    if (!resumedFromSnapshot) {
      this.awaitingResumeAck = false;
      this.ctlReady = false;
      this.lastSnapshottedDiskGen = -1;
      this.options.onBootMode?.({ resumedFromSnapshot: false, openChannels: [], diskWriteGen });
      return;
    }
    this.ctlReady = true;
    this.lastSnapshottedDiskGen = diskWriteGen;
    this.lastObservedDiskGen = diskWriteGen;
    this.lastDiskGenChangeAt = performance.now();
    const priorChannels = openChannels.filter((ch) => ch >= PORT_CHANNEL_BASE);
    this.awaitingResumeAck = true;
    this.resumePendingCloses = new Set(priorChannels);
    this.sendControlMessage({ t: 'resume', unixMs: Date.now() });
    this.sendControlMessage({ t: 'ping' });
    this.log(`[snapshot] resuming warm VM (closing ${priorChannels.length} prior channels)`);
    if (priorChannels.length === 0) {
      this.finishResumeAndOpenPanes();
    } else {
      this.resumeFallbackTimer = setTimeout(() => {
        this.resumeFallbackTimer = null;
        if (this.awaitingResumeAck && !this.disposed) this.finishResumeAndOpenPanes();
      }, 6000);
    }
    this.startSnapshotWatcher();
    this.options.onBootMode?.({ resumedFromSnapshot: true, openChannels, diskWriteGen });
  }

  finishResumeAndOpenPanes() {
    this.awaitingResumeAck = false;
    if (this.resumeFallbackTimer) {
      clearTimeout(this.resumeFallbackTimer);
      this.resumeFallbackTimer = null;
    }
    this.resumePendingCloses.clear();
    this.options.onStatus?.('ctl-ready', 'Resumed shell ready');
    if (this.pane) {
      this.pane.openedInGuest = false;
      this.pane.workspaceInputSent = false;
      this.ensurePaneOpen();
    }
  }

  // ---------------------------------------------------------------------
  // Terminal pane transport
  // ---------------------------------------------------------------------

  allocateChannel() {
    if (!this.multiportMode) {
      for (let ch = 1; ch < PORT_CHANNEL_BASE; ch += 1) {
        if (!this.channelOwners.has(ch)) return ch;
      }
      return 1;
    }
    for (let i = 0; i < MAX_PORTS; i += 1) {
      const idx = (this.nextChannelIndex + i) % MAX_PORTS;
      const ch = PORT_CHANNEL_BASE + idx;
      if (!this.channelOwners.has(ch)) {
        this.nextChannelIndex = (idx + 1) % MAX_PORTS;
        return ch;
      }
    }
    return PORT_CHANNEL_BASE;
  }

  connectTerminal({ cols = 80, rows = 24, bootScript = null, onData }) {
    if (this.pane) this.disconnectTerminal();
    const channel = this.allocateChannel();
    const pane = {
      channel,
      cols: Math.max(1, Math.trunc(cols)),
      rows: Math.max(1, Math.trunc(rows)),
      openedInGuest: false,
      onData,
      workspaceInputSent: false,
    };
    this.pane = pane;
    this.channelOwners.set(channel, 'primary');
    if (bootScript !== null) this.pendingBootScript = bootScript;
    this.publishOpenChannelsMask();
    if (this.ctlReady && !this.awaitingResumeAck) this.ensurePaneOpen();
    const pending = this.pendingBytes.get(channel);
    if (pending) {
      this.pendingBytes.delete(channel);
      for (const chunk of pending) onData?.(chunk);
    }
  }

  disconnectTerminal() {
    const pane = this.pane;
    if (!pane) return;
    const timer = this.resizeTimers.get(pane.channel);
    if (timer) {
      clearTimeout(timer);
      this.resizeTimers.delete(pane.channel);
    }
    if (this.ctlReady && pane.openedInGuest) {
      this.sendControlMessage({ t: 'close', ch: pane.channel });
      this.sendPortCloseFrame(pane.channel);
      // Keep the channel reserved until microterm-ctl confirms 'closed' so a
      // quick New shell gets a fresh port instead of racing the old PTY.
    } else {
      this.channelOwners.delete(pane.channel);
    }
    this.pane = null;
    this.publishOpenChannelsMask();
  }

  ensurePaneOpen() {
    const pane = this.pane;
    if (!pane || pane.openedInGuest || !this.ctlReady || this.awaitingResumeAck) return;
    pane.openedInGuest = true;
    this.publishOpenChannelsMask();
    if (pane.channel >= PORT_CHANNEL_BASE) {
      this.sendPortOpenFrame(pane.channel, `term${pane.channel}`);
    }
    const payload = { t: 'open', ch: pane.channel, cols: pane.cols, rows: pane.rows };
    if (pane.channel === PORT_CHANNEL_BASE && this.pendingBootScript) {
      payload.bootScript = this.pendingBootScript;
      this.pendingBootScript = '';
    }
    this.sendControlMessage(payload);
    this.options.onPaneOpen?.({ channel: pane.channel, cols: pane.cols, rows: pane.rows });
  }

  sendInput(text) {
    if (!this.pane || !text) return;
    this.sendInputBytes(this.pane.channel, textEncoder.encode(text));
  }

  sendInputBytes(channel, bytes) {
    for (let off = 0; off < bytes.byteLength; off += INPUT_CHUNK_BYTES) {
      const slice = bytes.subarray(off, Math.min(bytes.byteLength, off + INPUT_CHUNK_BYTES));
      this.writeStdinFrame(this.encodeInputFrame(channel, slice));
    }
  }

  resize(cols, rows) {
    const pane = this.pane;
    if (!pane) return;
    pane.cols = Math.max(1, Math.trunc(cols));
    pane.rows = Math.max(1, Math.trunc(rows));
    const existing = this.resizeTimers.get(pane.channel);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.resizeTimers.delete(pane.channel);
      if (!this.pane || !this.ctlReady || !this.pane.openedInGuest) return;
      this.sendControlMessage({ t: 'resize', ch: pane.channel, cols: pane.cols, rows: pane.rows });
    }, RESIZE_DEBOUNCE_MS);
    this.resizeTimers.set(pane.channel, timer);
  }

  deliverToPane(channel, bytes) {
    const pane = this.pane;
    if (pane && pane.channel === channel) {
      pane.onData?.(bytes);
      return;
    }
    const queue = this.pendingBytes.get(channel) || [];
    queue.push(bytes);
    let total = queue.reduce((n, b) => n + b.byteLength, 0);
    while (total > 256 * 1024 && queue.length > 1) total -= queue.shift().byteLength;
    this.pendingBytes.set(channel, queue);
  }

  sendControlMessage(payload) {
    this.sendInputBytes(CONTROL_CHANNEL, textEncoder.encode(`${JSON.stringify(payload)}\n`));
  }

  sendPortOpenFrame(channel, name) {
    this.writeStdinFrame(textEncoder.encode(`${MUX_RS}${MUX_PREFIX}|O|${channel}|${name}\n`));
  }

  sendPortCloseFrame(channel) {
    this.writeStdinFrame(textEncoder.encode(`${MUX_RS}${MUX_PREFIX}|C|${channel}|\n`));
  }

  encodeInputFrame(channel, bytes) {
    const head = textEncoder.encode(`${MUX_RS}${MUX_PREFIX}|I|${channel}|`);
    const frame = new Uint8Array(head.byteLength + bytes.byteLength * 2 + 1);
    frame.set(head, 0);
    let pos = head.byteLength;
    for (let i = 0; i < bytes.byteLength; i += 1) {
      frame[pos++] = hexDigit(bytes[i] >> 4);
      frame[pos++] = hexDigit(bytes[i] & 0x0f);
    }
    frame[pos] = 0x0a;
    return frame;
  }

  writeStdinFrame(frame) {
    if (!this.stdinCtrl || !this.stdinData) return;
    const cap = this.stdinData.length;
    const read = Atomics.load(this.stdinCtrl, 0);
    let write = Atomics.load(this.stdinCtrl, 1);
    const used = write >= read ? write - read : cap - read + write;
    const free = cap - used - 1;
    if (frame.byteLength > free) {
      this.pendingFrames.push(frame);
      this.scheduleStdinFlush();
      return;
    }
    this.writeFrameNow(frame);
  }

  writeFrameNow(frame) {
    const cap = this.stdinData.length;
    let write = Atomics.load(this.stdinCtrl, 1);
    for (let i = 0; i < frame.byteLength; i += 1) {
      this.stdinData[write] = frame[i];
      write = (write + 1) % cap;
    }
    Atomics.store(this.stdinCtrl, 1, write);
    Atomics.notify(this.stdinCtrl, 1);
  }

  scheduleStdinFlush() {
    if (this.stdinFlushTimer !== null) return;
    this.stdinFlushTimer = setTimeout(() => {
      this.stdinFlushTimer = null;
      this.flushPendingFrames();
    }, 2);
  }

  flushPendingFrames() {
    if (!this.stdinCtrl || !this.stdinData) return;
    const cap = this.stdinData.length;
    while (this.pendingFrames.length > 0) {
      const frame = this.pendingFrames[0];
      const read = Atomics.load(this.stdinCtrl, 0);
      const write = Atomics.load(this.stdinCtrl, 1);
      const used = write >= read ? write - read : cap - read + write;
      const free = cap - used - 1;
      if (frame.byteLength > free) {
        this.scheduleStdinFlush();
        return;
      }
      this.pendingFrames.shift();
      this.writeFrameNow(frame);
    }
  }

  // ---------------------------------------------------------------------
  // Live snapshots
  // ---------------------------------------------------------------------

  readDiskWriteGen() {
    if (!this.diskCtrl || this.diskCtrl.length < 8) return 0;
    const hi = Atomics.load(this.diskCtrl, 7) >>> 0;
    const lo = Atomics.load(this.diskCtrl, 6) >>> 0;
    return hi * 4294967296 + lo;
  }

  publishOpenChannelsMask() {
    if (!this.diskCtrl || this.diskCtrl.length < 10) return;
    let lo = 0;
    let hi = 0;
    const pane = this.pane;
    if (pane && pane.openedInGuest) {
      const idx = pane.channel - PORT_CHANNEL_BASE;
      if (idx >= 0 && idx < 32) lo |= 1 << idx;
      else if (idx >= 32 && idx < 64) hi |= 1 << (idx - 32);
    }
    Atomics.store(this.diskCtrl, 8, lo | 0);
    Atomics.store(this.diskCtrl, 9, hi | 0);
  }

  startSnapshotWatcher() {
    if (this.snapshotTimer !== null || this.safeMode || !this.multiportMode || !this.snapshotsAvailable) return;
    this.lastObservedDiskGen = this.readDiskWriteGen();
    this.lastDiskGenChangeAt = performance.now();
    this.snapshotTimer = setInterval(() => {
      if (
        this.disposed || this.safeMode || !this.snapshotsAvailable || !this.ctlReady ||
        this.awaitingResumeAck || this.snapshotInFlight || !this.bootOutputSeen
      ) return;
      const curGen = this.readDiskWriteGen();
      const now = performance.now();
      if (curGen !== this.lastObservedDiskGen) {
        this.lastObservedDiskGen = curGen;
        this.lastDiskGenChangeAt = now;
        return;
      }
      const quietMs = this.lastSnapshottedDiskGen < 0 ? 1200 : 1500;
      if (curGen !== this.lastSnapshottedDiskGen && now - this.lastDiskGenChangeAt >= quietMs) {
        this.requestSnapshot();
      }
    }, 400);
  }

  requestSnapshot() {
    if (this.snapshotInFlight || this.safeMode || !this.ctlReady || this.disposed) return false;
    this.snapshotInFlight = true;
    this.publishOpenChannelsMask();
    this.writeStdinFrame(textEncoder.encode(`${MUX_RS}${MUX_PREFIX}|S|0|/snap/snapshot.bin\n`));
    if (this.snapshotAckTimer) clearTimeout(this.snapshotAckTimer);
    this.snapshotAckTimer = setTimeout(() => {
      this.snapshotAckTimer = null;
      if (this.snapshotInFlight) {
        this.snapshotInFlight = false;
        this.log('[snapshot] request timed out');
      }
    }, 15000);
    return true;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.snapshotTimer) { clearInterval(this.snapshotTimer); this.snapshotTimer = null; }
    if (this.snapshotAckTimer) { clearTimeout(this.snapshotAckTimer); this.snapshotAckTimer = null; }
    if (this.resumeFallbackTimer) { clearTimeout(this.resumeFallbackTimer); this.resumeFallbackTimer = null; }
    if (this.stdinFlushTimer) { clearTimeout(this.stdinFlushTimer); this.stdinFlushTimer = null; }
    for (const timer of this.resizeTimers.values()) clearTimeout(timer);
    this.resizeTimers.clear();
    if (this.diskWriteTimer) { clearTimeout(this.diskWriteTimer); this.diskWriteTimer = null; }
    try { this.worker?.terminate(); } catch {}
    this.worker = null;
    try { this.workspaceWorker?.terminate(); } catch {}
    this.workspaceWorker = null;
    try {
      if (this.diskWorker) {
        this.diskWorker.postMessage({ type: 'close' });
        setTimeout(() => { try { this.diskWorker?.terminate(); } catch {} }, 50);
      }
    } catch {}
    this.diskWorker = null;
    this.pane = null;
  }
}

export { textEncoder, textDecoder };
