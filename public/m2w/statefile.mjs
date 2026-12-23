// Sidecar for a saved machine's host GPU state (host/gpustate.mjs saveGpu/loadGpu).
// Layout: "M2WGPU1\n" (8), u32 version=1, u32 nblobs, u32 jsonLen, u32 reserved,
//         u32 blobLen[nblobs], json bytes, then the blobs concatenated.
const MAGIC = [0x4d, 0x32, 0x57, 0x47, 0x50, 0x55, 0x31, 0x0a]; // "M2WGPU1\n"
const HEADER = 24;

export function encodeGpuStateFile({ json, blobs }) {
  const enc = new TextEncoder();
  const jb = typeof json === 'string' ? enc.encode(json) : json;
  const n = blobs.length;
  let total = HEADER + n * 4 + jb.length;
  for (const b of blobs) total += b.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set(MAGIC, 0);
  dv.setUint32(8, 1, true);
  dv.setUint32(12, n, true);
  dv.setUint32(16, jb.length, true);
  dv.setUint32(20, 0, true);
  let at = HEADER;
  for (const b of blobs) { dv.setUint32(at, b.length, true); at += 4; }
  out.set(jb, at); at += jb.length;
  for (const b of blobs) { out.set(b, at); at += b.length; }
  return out;
}

export function parseGpuStateFile(input) {
  // plain Uint8Array view even when given a Node/Deno Buffer (Buffer.slice() is a view, not a copy)
  const u8 = input instanceof Uint8Array ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  if (u8.length < HEADER) throw new Error('m2w GPU state: too short');
  for (let i = 0; i < 8; i++) if (u8[i] !== MAGIC[i]) throw new Error('m2w GPU state: bad magic');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const version = dv.getUint32(8, true), n = dv.getUint32(12, true), jsonLen = dv.getUint32(16, true);
  if (version !== 1) throw new Error(`m2w GPU state: version ${version}`);
  const lensAt = HEADER, lensEnd = HEADER + n * 4;
  if (lensEnd + jsonLen > u8.length) throw new Error('m2w GPU state: truncated header');
  const json = new TextDecoder().decode(u8.subarray(lensEnd, lensEnd + jsonLen));
  let at = lensEnd + jsonLen;
  const blobs = new Array(n);
  for (let i = 0; i < n; i++) {
    const len = dv.getUint32(lensAt + i * 4, true);
    if (at + len > u8.length) throw new Error(`m2w GPU state: blob ${i} truncated`);
    blobs[i] = u8.subarray(at, at + len);
    at += len;
  }
  return { json, blob: (i) => blobs[i], blobs, bytes: u8.length };
}
