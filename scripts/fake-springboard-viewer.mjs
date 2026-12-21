#!/usr/bin/env node
// Live viewer for the unkernel/SpringBoard SFBR ring + real app UI frames.
// Serves the real display / Settings app frame as a browser canvas and forwards
// pointer/button input to the restored VM's touch bridge (scripts/run-live-node.mjs).
//
// Honest-state model:
//   * `/status` aggregates the host controller state file, bridge /health and
//     lifecycle files in the work tree so the page can show starting / warming /
//     app ready / home / restarting / offline instead of a silent stale frame.
//   * The HTML embeds a build hash; when the server restarts with new JS the
//     open page reloads itself automatically (no manual hard-refresh).
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    ring: { type: 'string' },
    port: { type: 'string' },
    host: { type: 'string' },
    bridge: { type: 'string' },
    work: { type: 'string' },
  },
})
const ringPath = values.ring || path.resolve('.simuweb-x86/unkernel/simfb.ring')
const workDir = values.work || path.dirname(ringPath)
const port = Number(values.port || process.env.PORT || 5190)
const host = values.host || '127.0.0.1'
const bridgeUrl = (values.bridge || process.env.TOUCH_BRIDGE || 'http://127.0.0.1:5191').replace(/\/+$/, '')
const HEADER_BYTES = 4096
const VIEWER_TEMPLATE_VERSION = 'viewer-v3'

function readFrame(afterSeq) {
  let fd
  try {
    fd = fs.openSync(ringPath, 'r')
    const header = Buffer.allocUnsafe(HEADER_BYTES)
    const headerRead = fs.readSync(fd, header, 0, HEADER_BYTES, 0)
    if (headerRead < 64 || header.toString('latin1', 0, 4) !== 'SFBR') return null
    const nslots = header.readUInt32LE(8)
    const slotBytes = header.readUInt32LE(12)
    const width = header.readUInt32LE(16)
    const height = header.readUInt32LE(20)
    const stride = header.readUInt32LE(24)
    const seq = Number(header.readBigUInt64LE(32))
    if (seq === afterSeq) return { unchanged: true, seq }
    const latest = header.readUInt32LE(40)
    if (!nslots || latest >= nslots || !slotBytes || width < 1 || height < 1 ||
        width > 8192 || height > 8192 || stride < width * 4 || stride > width * 16) return null
    const slotOff = 64 + 32 * latest
    if (slotOff + 32 > HEADER_BYTES) return null
    const slotSeq = Number(header.readBigUInt64LE(slotOff))
    const slotWidth = header.readUInt32LE(slotOff + 16)
    const slotHeight = header.readUInt32LE(slotOff + 20)
    const slotStride = header.readUInt32LE(slotOff + 24)
    if (slotSeq !== seq || slotWidth !== width || slotHeight !== height ||
        slotStride !== stride || slotStride < width * 4) return null
    const pixelBytes = slotStride * height
    if (pixelBytes > 256 * 1024 * 1024) return null
    const pixels = Buffer.allocUnsafe(pixelBytes)
    const start = HEADER_BYTES + latest * slotBytes
    let total = 0
    while (total < pixelBytes) {
      const n = fs.readSync(fd, pixels, total, pixelBytes - total, start + total)
      if (!(n > 0)) break
      total += n
    }
    if (total !== pixelBytes) return null
    return { width, height, stride: slotStride, seq, pixels }
  } catch {
    return null
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
  }
}
function readRingSeq() {
  try {
    const fd = fs.openSync(ringPath, 'r')
    const header = Buffer.allocUnsafe(64)
    const n = fs.readSync(fd, header, 0, 64, 0)
    fs.closeSync(fd)
    if (n < 64 || header.toString('latin1', 0, 4) !== 'SFBR') return null
    return {
      seq: Number(header.readBigUInt64LE(32)),
      width: header.readUInt32LE(16),
      height: header.readUInt32LE(20),
    }
  } catch { return null }
}

const htmlTemplate = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SimuWeb — Live Simulator</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height: 100%; overflow: hidden; }
  body { margin: 0; background: #0c0f15; color: #e8ecf4;
         font: 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
         display: flex; flex-direction: column; height: 100vh; height: 100dvh; }
  header { display: flex; align-items: center; gap: 10px; padding: 7px 14px;
           flex: 0 0 auto; min-height: 40px; }
  h1 { margin: 0; font-size: 14px; font-weight: 600; letter-spacing: .2px; white-space: nowrap; }
  h1 span { color: #8b94a8; font-weight: 500; }
  .meta { flex: 1 1 auto; min-width: 0; color: #9aa4b8; font-size: 11px; text-align: center;
          white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .meta b { color: #9fe0a8; font-weight: 600; }
  .meta.warn b { color: #f0c36d; }
  .meta.bad b { color: #ff8a8a; }
  .actions { display: flex; gap: 6px; flex: 0 0 auto; }
  button { background: #1d2330; color: #e8ecf4; border: 1px solid #333d51;
           border-radius: 8px; padding: 5px 10px; font: inherit; font-size: 12px; cursor: pointer; }
  button:hover { background: #283144; }
  button:active { background: #2563eb; border-color: #3b82f6; }
  button:disabled { opacity: .45; cursor: default; }
  button.primary { background: #1c3a2a; border-color: #2d6b47; }
  button.primary:hover { background: #24513a; }
  .stage { position: relative; flex: 1 1 auto; min-height: 0; display: flex;
           align-items: center; justify-content: center; padding: 8px 12px 12px; }
  .phone { position: relative; flex: 0 0 auto; border-radius: 26px; background: #000;
           box-shadow: 0 0 0 5px #1e2431, 0 20px 60px #000c; overflow: hidden; }
  canvas { display: block; width: 100%; height: 100%; background: #000;
           cursor: pointer; touch-action: none; user-select: none; -webkit-user-select: none;
           -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; image-rendering: auto; }
  canvas.touching { cursor: grabbing; }
  canvas.inert { cursor: default; }
  .overlay { position: absolute; inset: 0; display: flex; flex-direction: column;
             align-items: center; justify-content: center; gap: 10px; text-align: center;
             padding: 26px 22px; background: radial-gradient(circle at 50% 35%, #172033 0%, #0c1119 70%);
             color: #e8ecf4; opacity: 0; pointer-events: none; transition: opacity .18s ease; }
  .overlay.show { opacity: 1; pointer-events: auto; }
  .overlay .glyph { width: 46px; height: 46px; border-radius: 50%; border: 3px solid #2c3950;
                    border-top-color: #6aa5ff; animation: spin 1.1s linear infinite; }
  .overlay.static .glyph { animation: none; border-color: #44506a; border-top-color: #44506a;
                           display: flex; align-items: center; justify-content: center; font-size: 20px; }
  .overlay.warming .glyph { border-top-color: #f0c36d; }
  .overlay.error .glyph { border-top-color: #ff8a8a; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .overlay .title { font-size: 16px; font-weight: 650; letter-spacing: .1px; }
  .overlay .detail { font-size: 12px; color: #9aa4b8; max-width: 270px; line-height: 1.45; }
  .overlay .elapsed { font-size: 11px; color: #6f7b91; font-variant-numeric: tabular-nums; }
  .home-banner { position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%);
                 max-width: 88%; padding: 8px 12px; border-radius: 10px; background: #1b2230ee;
                 border: 1px solid #3a455a; color: #e8ecf4; font-size: 11.5px; text-align: center;
                 box-shadow: 0 8px 26px #000a; opacity: 0; transition: opacity .18s; pointer-events: none; }
  .home-banner.show { opacity: 1; }
  .toast { position: absolute; left: 50%; bottom: 22px; transform: translate(-50%, 8px);
           max-width: min(460px, 86vw); padding: 8px 13px; border-radius: 10px;
           background: #1b2230ee; border: 1px solid #3a455a; color: #e8ecf4; font-size: 12px;
           box-shadow: 0 8px 26px #000a; opacity: 0; pointer-events: none; transition: opacity .15s, transform .15s; z-index: 20; }
  .toast.show { opacity: 1; transform: translate(-50%, 0); }
  .toast.error { border-color: #b94747; background: #391a1dee; color: #ffd9d9; }
  .touch-dot { position: fixed; left: 0; top: 0; width: 34px; height: 34px; margin: -17px 0 0 -17px;
               border-radius: 50%; border: 2px solid rgba(125,178,255,.85);
               background: rgba(125,178,255,.12); box-shadow: 0 0 14px rgba(79,143,255,.55);
               pointer-events: none; opacity: 0; transform: scale(.65);
               transition: opacity .12s ease, transform .12s ease; z-index: 10; }
  .touch-dot.show { opacity: 1; transform: scale(1); }
  .tap-ripple { position: absolute; width: 46px; height: 46px; margin: -23px 0 0 -23px;
                border-radius: 50%; border: 2px solid rgba(125,178,255,.95);
                background: rgba(125,178,255,.22); pointer-events: none; z-index: 12;
                animation: ripple .38s ease-out forwards; }
  @keyframes ripple { from { transform: scale(.35); opacity: .95; } to { transform: scale(1.6); opacity: 0; } }
</style>
</head>
<body>
<header>
  <h1>SimuWeb <span>Live</span></h1>
  <div class="meta" id="meta"><b>connecting…</b></div>
  <div class="actions">
    <button id="btn-back" type="button" title="Navigate back in the app">← Back</button>
    <button id="btn-home" type="button" title="Press the Home button">Home</button>
    <button id="btn-lock" type="button" title="Press the Lock button">Lock</button>
  </div>
</header>
<main class="stage" id="stage">
  <div class="phone" id="phone">
    <canvas id="screen" width="402" height="874" aria-label="Live simulator display — click and drag to send touches"></canvas>
    <div class="overlay" id="overlay" role="status">
      <div class="glyph" id="overlayGlyph"></div>
      <div class="title" id="overlayTitle">Connecting…</div>
      <div class="detail" id="overlayDetail"></div>
      <div class="elapsed" id="overlayElapsed"></div>
    </div>
    <div class="home-banner" id="homeBanner"></div>
  </div>
  <div class="toast" id="toast" role="status"></div>
  <div class="touch-dot" id="touchDot" aria-hidden="true"></div>
</main>
<script>
const CLIENT_BUILD = __VIEWER_BUILD__;
const canvas = document.getElementById('screen');
const ctx = canvas.getContext('2d');
const meta = document.getElementById('meta');
const toast = document.getElementById('toast');
const stage = document.getElementById('stage');
const phone = document.getElementById('phone');
const overlay = document.getElementById('overlay');
const overlayTitle = document.getElementById('overlayTitle');
const overlayDetail = document.getElementById('overlayDetail');
const overlayElapsed = document.getElementById('overlayElapsed');
const homeBanner = document.getElementById('homeBanner');
const touchDot = document.getElementById('touchDot');
let toastTimer = 0;
let statusData = null;
let viewState = 'starting';
let viewMeta = '';
let lastStatusAt = 0;
let lastSeq = -1;
let ringImage = null;
let lastAppSig = '';
let appFrameShown = false;
let reloadGuardAt = 0;
let pendingTapAt = 0;
let lastTapLatency = 0;
let statusTimer = 0;
let framePollTimer = 0;

function refreshMeta() {
  meta.innerHTML = viewMeta;
  meta.className = 'meta' + (viewState === 'starting' || viewState === 'warming' ? ' warn' : (viewState === 'restarting' || viewState === 'offline' ? ' bad' : ''));
}
function showToast(text, error) {
  toast.textContent = text;
  toast.className = 'toast show' + (error ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.className = 'toast'; }, 3200);
}
function fitCanvas() {
  const availW = Math.max(80, stage.clientWidth - 28);
  const availH = Math.max(80, stage.clientHeight - 26);
  const ratio = canvas.width / canvas.height;
  const w = Math.min(availW, availH * ratio);
  const h = w / ratio;
  phone.style.width = Math.floor(w) + 'px';
  phone.style.height = Math.floor(h) + 'px';
}
addEventListener('resize', fitCanvas);
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(fitCanvas).observe(stage);

function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60), r = s % 60;
  return m > 0 ? m + 'm ' + String(r).padStart(2, '0') + 's' : r + 's';
}
function escapeHtml(s) {
  return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// ---- state derivation ----
function deriveState(s) {
  const ctrl = (s && s.controller) || null;
  const bridge = s && s.bridge;
  const files = (s && s.files) || {};
  const phase = ctrl && ctrl.phase;
  const bridgeOk = !!(bridge && bridge.ok);
  const guestAlive = bridgeOk && bridge.guestAlive !== false;
  const detail = ctrl && ctrl.detail ? String(ctrl.detail) : '';
  const appName = (ctrl && ctrl.appName) || 'Settings';
  const since = ctrl && ctrl.since ? ctrl.since : lastStatusAt;
  if (phase === 'restarting') return { state: 'restarting', title: 'Restarting simulator…', detail, since };
  if (phase === 'offline') return { state: 'offline', title: 'Simulator offline', detail, since };
  if (phase === 'warming') return { state: 'warming', title: 'Warming up Settings…', detail: detail || 'preparing pages so clicks respond quickly', since };
  if (phase === 'starting' || phase === 'booting' || phase === 'injecting' || phase === 'launching') {
    return { state: 'starting', title: phase === 'launching' ? 'Opening ' + appName + '…' : 'Starting simulator…', detail, since };
  }
  if (!bridgeOk) {
    return { state: 'restarting', title: 'Simulator unreachable', detail: (ctrl && ctrl.detail) || 'touch bridge down — waiting for controller recovery', since };
  }
  if (!guestAlive) {
    return { state: 'offline', title: 'Simulator unresponsive', detail: bridge.lastError || bridge.guestLastError || 'guest probe failed — restarting automatically', since };
  }
  if (files.appFocus && files.appReady) return { state: 'app', title: '', detail: '', since };
  if (files.appFocus && !files.appReady) return { state: 'warming', title: appName + ' is almost ready…', detail: 'App window is open; waiting for it to become interactive.', since };
  if (files.appBooting) return { state: 'starting', title: 'Opening ' + appName + '…', detail: (phase === 'launching' && ctrl && ctrl.detail) || 'starting the app', since };
  return { state: 'home', title: '', detail: '', since };
}

function applyStatus(s) {
  if (!s) return;
  if (s.viewerBuild && s.viewerBuild !== CLIENT_BUILD) {
    if (Date.now() - reloadGuardAt > 4000) { location.reload(); return; }
  }
  statusData = s;
  lastStatusAt = Date.now();
  const oldState = viewState;
  const d = deriveState(s);
  viewState = d.state;
  const bridge = s.bridge;
  const files = s.files || {};
  const ctrl = s.controller || {};
  const appName = ctrl.appName || 'Settings';
  const touchReady = !!(bridge && bridge.ok && bridge.daemon && bridge.guestAlive !== false);
  const touchText = touchReady ? 'touch ready' : (bridge && bridge.ok && bridge.guestAlive === false ? 'guest unresponsive' : 'touch offline');

  // meta line
  if (d.state === 'app') {
    const dims = files.appFrame && files.appFrame.exists ? '' : ' · awaiting frame';
    const lat = lastTapLatency ? ' · tap→frame ' + (lastTapLatency / 1000).toFixed(1) + 's' : '';
    viewMeta = '<b>' + escapeHtml(appName) + ' · ready</b> · ' + touchText + dims + lat;
  } else if (d.state === 'home') {
    viewMeta = '<b>Home screen</b> · tap Settings icon to open Settings · ' + touchText;
  } else if (d.state === 'warming') {
    viewMeta = '<b>' + escapeHtml(appName) + ' warming up…</b> · ' + touchText;
  } else {
    viewMeta = '<b>' + escapeHtml(d.title) + '</b>' + (d.detail ? ' · ' + escapeHtml(d.detail) : '');
  }
  refreshMeta();

  // overlay state
  if (d.state === 'app' || d.state === 'home') {
    overlay.className = 'overlay';
  } else {
    overlay.className = 'overlay show' + (d.state === 'warming' ? ' warming' : (d.state === 'restarting' || d.state === 'offline' ? ' error' : ''));
    overlayTitle.textContent = d.title;
    overlayDetail.textContent = d.detail || '';
    overlayElapsed.textContent = d.since ? 'elapsed ' + fmtDur(Date.now() - d.since) : '';
  }
  homeBanner.className = 'home-banner' + (d.state === 'home' ? ' show' : '');
  homeBanner.textContent = 'Home screen snapshot — tap the Settings icon to open Settings';
  canvas.classList.toggle('inert', !(d.state === 'app' || d.state === 'home'));

  // buttons enabled state
  document.getElementById('btn-back').disabled = !(d.state === 'app' && files.appFocus);
  document.getElementById('btn-home').disabled = (d.state === 'starting' || d.state === 'warming' || d.state === 'restarting' || d.state === 'offline');

  if (oldState !== viewState) {
    if (viewState === 'app') { lastAppSig = ''; lastSeq = -1; scheduleFramePoll(0); }
    else if (viewState === 'home') { lastSeq = -1; lastAppSig = ''; scheduleFramePoll(0); }
    else {
      // clear stale content: never show a stale screenshot as live
      canvas.width = 402; canvas.height = 874;
      ctx.fillStyle = '#0b0f16'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      fitCanvas();
    }
  }
}

// ---- status polling ----
async function pollStatus() {
  try {
    const res = await fetch('/status', { cache: 'no-store' });
    if (res.ok) applyStatus(await res.json());
  } catch (e) {
    // viewer server itself unreachable: reload after a moment (controller may be restarting)
    if (!statusData) {
      viewState = 'offline';
      overlay.className = 'overlay show error';
      overlayTitle.textContent = 'Viewer offline';
      overlayDetail.textContent = 'Cannot reach the viewer server. Retrying…';
      viewMeta = '<b>Viewer offline</b> · retrying…';
      refreshMeta();
    }
  }
  statusTimer = setTimeout(pollStatus, viewState === 'app' || viewState === 'home' ? 1200 : 600);
}

// ---- frame polling ----
function scheduleFramePoll(ms) {
  clearTimeout(framePollTimer);
  framePollTimer = setTimeout(pollFrame, ms);
}
async function pollFrame() {
  if (viewState === 'app') {
    try {
      const headers = {};
      if (lastAppSig) headers['If-None-Match'] = lastAppSig;
      const res = await fetch('/appframe', { cache: 'no-store', headers });
      if (res.status === 200) {
        const sig = res.headers.get('ETag') || ((res.headers.get('X-App-Mtime') || '') + ':' + (res.headers.get('X-App-Size') || ''));
        const blob = await res.blob();
        const bitmap = await createImageBitmap(blob);
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width; canvas.height = bitmap.height; fitCanvas();
        }
        ctx.drawImage(bitmap, 0, 0);
        if (typeof bitmap.close === 'function') bitmap.close();
        lastAppSig = sig;
        appFrameShown = true;
        if (pendingTapAt) {
          lastTapLatency = Math.round(performance.now() - pendingTapAt);
          pendingTapAt = 0;
          const an = (statusData && statusData.controller && statusData.controller.appName) || 'Settings';
          viewMeta = '<b>' + escapeHtml(an) + ' · ready</b> · tap→frame ' + (lastTapLatency / 1000).toFixed(1) + 's';
          refreshMeta();
        }
      } else if (res.status === 304) {
        // unchanged
      } else {
        // /appframe 404: app lost focus/died; refresh status right away (no stale ring fallback)
        lastAppSig = '';
        appFrameShown = false;
        pollStatus();
      }
    } catch (e) {}
    scheduleFramePoll(50);
    return;
  }
  if (viewState === 'home') {
    try {
      const hr = await fetch('/homeframe', { cache: 'no-store' });
      if (hr.status === 200) {
        const blob = await hr.blob();
        const bitmap = await createImageBitmap(blob);
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width; canvas.height = bitmap.height; fitCanvas();
        }
        ctx.drawImage(bitmap, 0, 0);
        if (typeof bitmap.close === 'function') bitmap.close();
        scheduleFramePoll(400);
        return;
      }
    } catch (e) {}
    try {
      const response = await fetch('/frame?seq=' + lastSeq, { cache: 'no-store' });
      if (response.status === 200) {
        const width = Number(response.headers.get('X-Width'));
        const height = Number(response.headers.get('X-Height'));
        const stride = Number(response.headers.get('X-Stride'));
        const seq = Number(response.headers.get('X-Seq'));
        const source = new Uint8Array(await response.arrayBuffer());
        if (width > 0 && height > 0 && stride >= width * 4 && source.byteLength >= stride * height) {
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width; canvas.height = height; fitCanvas();
          }
          if (!ringImage || ringImage.width !== width || ringImage.height !== height)
            ringImage = ctx.createImageData(width, height);
          const data = ringImage.data;
          for (let y = 0; y < height; y++) {
            const row = y * stride, out = y * width * 4;
            for (let x = 0; x < width; x++) {
              const si = row + x * 4, di = out + x * 4;
              data[di] = source[si + 2]; data[di + 1] = source[si + 1]; data[di + 2] = source[si]; data[di + 3] = 255;
            }
          }
          ctx.putImageData(ringImage, 0, 0);
          lastSeq = seq;
        }
      }
    } catch (e) {}
    scheduleFramePoll(120);
    return;
  }
  // Other states: overlay is opaque; retry soon in case status polling lags.
  scheduleFramePoll(300);
}

// ---- touch input ----
const sendQueue = [];
let sendBusy = false;
async function pumpSendQueue() {
  if (sendBusy) return;
  const item = sendQueue.shift();
  if (!item) return;
  sendBusy = true;
  try {
    const path = item.kind === 'button' ? '/button' : '/touch';
    const payload = item.kind === 'button'
      ? { name: item.name, holdMs: item.holdMs, mode: item.mode }
      : { phase: item.phase, x: item.x, y: item.y };
    if (item.kind !== 'button' && item.edge) payload.edge = item.edge;
    const response = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), cache: 'no-store',
    });
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok || (data && data.ok === false)) {
      const message = (data && data.error) || ('HTTP ' + response.status);
      throw new Error(message);
    }
    if (data && data.ignored) {
      if (item.kind === 'button') showToast(item.name === 'home' ? 'App is still starting — Home ignored' : 'Ignored while starting', true);
      else showToast('App is still starting — tap ignored', true);
    } else if (data && data.back && item.kind === 'button') {
      // no toast needed
    } else if (data && data.warming && item.kind === 'touch' && item.phase === 'up') {
      showToast('Sent — app is still warming up, tap may be ignored');
    }
  } catch (error) {
    showToast('touch: ' + (error && error.message ? error.message : error), true);
  } finally {
    sendBusy = false;
    if (sendQueue.length) pumpSendQueue();
  }
}
function enqueueTouch(phase, x, y, edge) {
  if (phase === 'move' && sendQueue.length) {
    const last = sendQueue[sendQueue.length - 1];
    if (last.kind === 'touch' && last.phase === 'move') { last.x = x; last.y = y; return; }
  }
  sendQueue.push({ kind: 'touch', phase, x, y, edge: edge || undefined });
  pumpSendQueue();
}
function pressButton(name, extra) {
  sendQueue.push(Object.assign({ kind: 'button', name }, extra || {}));
  pumpSendQueue();
}
document.getElementById('btn-home').addEventListener('click', () => {
  pendingTapAt = 0; lastTapLatency = 0;
  pressButton('home');
});
document.getElementById('btn-back').addEventListener('click', () => pressButton('back', { mode: 'tap' }));
document.getElementById('btn-lock').addEventListener('click', () => pressButton('lock'));

function normEvent(e) {
  const r = canvas.getBoundingClientRect();
  const clamp = (v) => Math.max(0, Math.min(1, v));
  return {
    x: clamp((e.clientX - r.left) / Math.max(1, r.width)),
    y: clamp((e.clientY - r.top) / Math.max(1, r.height)),
  };
}
function edgeFor(x, y) {
  const w = canvas.width, h = canvas.height;
  const m = 0.04 * w;
  const px = x * w, py = y * h;
  if (py >= h - m) return 'bottom';
  if (py <= m) return 'top';
  if (px <= m) return 'left';
  if (px >= w - m) return 'right';
  return null;
}
function moveDot(e) {
  touchDot.style.left = e.clientX + 'px';
  touchDot.style.top = e.clientY + 'px';
}
function spawnRipple(e) {
  try {
    const pr = phone.getBoundingClientRect();
    const el = document.createElement('div');
    el.className = 'tap-ripple';
    el.style.left = (e.clientX - pr.left) + 'px';
    el.style.top = (e.clientY - pr.top) + 'px';
    phone.appendChild(el);
    setTimeout(() => el.remove(), 420);
  } catch {}
}
const MIN_HOLD_MS = 55;
let active = null;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (active !== null) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  if (viewState !== 'app' && viewState !== 'home') {
    if (viewState === 'warming') showToast('Settings is still warming up — tap may be ignored');
    else showToast('Simulator is ' + (viewState === 'restarting' ? 'restarting' : 'starting') + ' — taps are ignored for now', true);
    return;
  }
  try { canvas.setPointerCapture(e.pointerId); } catch {}
  const p = normEvent(e);
  active = { id: e.pointerId, lastX: p.x, lastY: p.y, downAt: performance.now() };
  canvas.classList.add('touching');
  moveDot(e);
  spawnRipple(e);
  touchDot.classList.add('show');
  enqueueTouch('down', p.x, p.y, edgeFor(p.x, p.y));
});
canvas.addEventListener('pointermove', (e) => {
  if (!active || e.pointerId !== active.id) return;
  e.preventDefault();
  moveDot(e);
  const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
  const ev = events && events.length ? events[events.length - 1] : e;
  const p = normEvent(ev);
  const dx = (p.x - active.lastX) * canvas.width;
  const dy = (p.y - active.lastY) * canvas.height;
  if (Math.abs(dx) < 0.75 && Math.abs(dy) < 0.75) return;
  active.lastX = p.x; active.lastY = p.y;
  enqueueTouch('move', p.x, p.y);
});
function finishPointer(e, cancelled) {
  if (!active || e.pointerId !== active.id) return;
  e.preventDefault();
  const state = active;
  active = null;
  canvas.classList.remove('touching');
  touchDot.classList.remove('show');
  try { canvas.releasePointerCapture(e.pointerId); } catch {}
  let x = state.lastX, y = state.lastY;
  if (!cancelled) {
    const p = normEvent(e);
    const dx = (p.x - state.lastX) * canvas.width;
    const dy = (p.y - state.lastY) * canvas.height;
    if (Math.abs(dx) >= 0.75 || Math.abs(dy) >= 0.75) enqueueTouch('move', p.x, p.y);
    x = p.x; y = p.y;
  }
  if (viewState === 'app' && !cancelled) { pendingTapAt = performance.now(); lastTapLatency = 0; }
  const remaining = Math.max(0, MIN_HOLD_MS - (performance.now() - state.downAt));
  setTimeout(() => enqueueTouch('up', x, y), remaining);
}
canvas.addEventListener('pointerup', (e) => finishPointer(e, false));
canvas.addEventListener('pointercancel', (e) => finishPointer(e, true));
canvas.addEventListener('lostpointercapture', (e) => finishPointer(e, true));

fitCanvas();
pollStatus();
pollFrame();
setInterval(() => {
  // keep elapsed timers ticking even without a status change
  if (viewState !== 'app' && viewState !== 'home' && statusData) {
    const d = deriveState(statusData);
    if (d.since) overlayElapsed.textContent = 'elapsed ' + fmtDur(Date.now() - d.since);
  }
  // Pending tap: no "redrawing…" chatter. The ripple is instant local feedback;
  // the meta line only reports tap→frame once the new frame is painted.
  if (viewState === 'app' && pendingTapAt && performance.now() - pendingTapAt > 20000) {
    pendingTapAt = 0;
  }
}, 250);
</script>
</body>
</html>`

const VIEWER_BUILD = VIEWER_TEMPLATE_VERSION + '-' + crypto.createHash('sha1').update(htmlTemplate).digest('hex').slice(0, 10)
const html = htmlTemplate.replace('__VIEWER_BUILD__', JSON.stringify(VIEWER_BUILD))

function readBody(req, limit = 32768) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms) : undefined
}

async function proxyBridge(req, res, pathname) {
  try {
    if (pathname === '/bridge/health') {
      const response = await fetch(bridgeUrl + '/health', {
        cache: 'no-store', signal: timeoutSignal(3000),
      })
      const text = await response.text()
      res.writeHead(response.status, {
        'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(text)
      return
    }
    const raw = await readBody(req)
    const target = pathname === '/button' ? '/button' : '/touch'
    const response = await fetch(bridgeUrl + target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw,
      signal: timeoutSignal(15000),
    })
    const text = await response.text()
    res.writeHead(response.status, {
      'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(text)
  } catch (error) {
    const message = 'touch bridge unavailable: ' + (error && error.message ? error.message : String(error))
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ ok: false, error: message }))
  }
}

function readJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}
function fileInfo(name) {
  try {
    const st = fs.statSync(path.join(workDir, name))
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs, ageMs: Date.now() - st.mtimeMs }
  } catch { return { exists: false } }
}
let statusCache = null
let statusCacheAt = 0
async function buildStatus() {
  const now = Date.now()
  if (statusCache && now - statusCacheAt < 200) return statusCache
  let bridge = null
  try {
    const r = await fetch(bridgeUrl + '/health', { cache: 'no-store', signal: timeoutSignal(1500) })
    if (r.ok) bridge = await r.json()
  } catch {}
  const controller = readJsonFile(path.join(workDir, 'controller-state.json'))
  const status = {
    viewerBuild: VIEWER_BUILD,
    now,
    controller,
    bridge,
    files: {
      appFocus: fs.existsSync(path.join(workDir, 'app-focus')),
      appReady: fs.existsSync(path.join(workDir, 'app-ready')),
      appBooting: fs.existsSync(path.join(workDir, 'app-booting')),
      appFrame: fileInfo('app-frame.png'),
      appHeartbeat: fileInfo('app-heartbeat'),
      ring: readRingSeq(),
    },
  }
  statusCache = status
  statusCacheAt = now
  return status
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(html)
    return
  }
  if (req.method === 'GET' && url.pathname === '/version') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ viewerBuild: VIEWER_BUILD }))
    return
  }
  if (req.method === 'GET' && url.pathname === '/status') {
    const status = await buildStatus()
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(status))
    return
  }
  if (req.method === 'GET' && url.pathname === '/appframe') {
    const focusFile = path.join(workDir, 'app-focus')
    const frameFile = path.join(workDir, 'app-frame.png')
    if (!fs.existsSync(focusFile)) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: 'app not focused' }))
      return
    }
    try {
      const st = fs.statSync(frameFile)
      const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, {
          'Cache-Control': 'no-store', 'ETag': etag,
          'X-App-Mtime': String(st.mtimeMs), 'X-App-Size': String(st.size),
        })
        res.end()
        return
      }
      const png = fs.readFileSync(frameFile)
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'ETag': etag,
        'X-App-Mtime': String(st.mtimeMs),
        'X-App-Size': String(st.size),
      })
      res.end(png)
    } catch (error) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/homeframe') {
    try {
      const png = fs.readFileSync(path.join(workDir, 'home-frame.png'))
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
      res.end(png)
    } catch {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: 'no home frame' }))
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/frame') {
    const after = Number(url.searchParams.get('seq') || '-1')
    const frame = readFrame(after)
    if (!frame) {
      res.writeHead(204, { 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (frame.unchanged) {
      res.writeHead(204, { 'Cache-Control': 'no-store', 'X-Seq': String(frame.seq) })
      res.end()
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Width': String(frame.width),
      'X-Height': String(frame.height),
      'X-Stride': String(frame.stride),
      'X-Seq': String(frame.seq),
    })
    res.end(frame.pixels)
    return
  }
  if (req.method === 'GET' && url.pathname === '/bridge/health') {
    await proxyBridge(req, res, url.pathname)
    return
  }
  if (req.method === 'POST' && (url.pathname === '/touch' || url.pathname === '/button')) {
    await proxyBridge(req, res, url.pathname)
    return
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' })
  res.end('not found')
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    try {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end(String(error))
    } catch {}
  })
})

server.listen(port, host, () => {
  console.log(`SimuWeb live viewer: http://${host}:${port} build=${VIEWER_BUILD}`)
  console.log(`ring: ${ringPath}`)
  console.log(`work: ${workDir}`)
  console.log(`touch bridge: ${bridgeUrl}`)
})
