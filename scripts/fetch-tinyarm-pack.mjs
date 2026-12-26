#!/usr/bin/env node
// Download a Microterm/TinyARM AArch64 boot pack for the local SimuWeb
// TinyARM prototype (public/tinyarm.html).
//
// The pack is stored under .simuweb-x86/tinyarm-packs/<id>/ (gitignored) and
// the browser server serves it at /tinyarm-packs/<id>/. Files are expanded to
// raw bytes so the TinyARM worker can stream them straight into OPFS without
// relying on cross-origin CDN fetches or Content-Encoding quirks.
//
//   node scripts/fetch-tinyarm-pack.mjs [alpine-arm64]
//   node scripts/fetch-tinyarm-pack.mjs alpine-arm64-ios
//
// Env: TINYARM_PACKS_DIR, TINYARM_PACK_CDN (default https://cdn.microterm.dev/packs)
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CDN = (process.env.TINYARM_PACK_CDN || 'https://cdn.microterm.dev/packs').replace(/\/+$/, '')
const OUT_ROOT = process.env.TINYARM_PACKS_DIR || path.join(ROOT, '.simuweb-x86/tinyarm-packs')

const args = process.argv.slice(2)
const force = args.includes('--force')
const packId = args.find((a) => !a.startsWith('-')) || 'alpine-arm64'

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function entriesFor(manifest) {
  const list = []
  if (manifest.config?.file) {
    list.push({ file: manifest.config.file, sha256: manifest.config.sha256, kind: 'config' })
  }
  if (manifest.kernel?.file) {
    list.push({ file: manifest.kernel.file, sha256: manifest.kernel.sha256, kind: 'kernel' })
  }
  for (const chunk of manifest.rootfs?.chunks || []) {
    list.push({ file: chunk.file, sha256: chunk.sha256, kind: `rootfs-${chunk.index}` })
  }
  return list
}

async function download(url) {
  const res = await fetch(url, { headers: { 'accept-encoding': 'br' } })
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
  const buf = Buffer.from(await res.arrayBuffer())
  return buf
}

function decodeIfBrotli(buf, expectedSha) {
  if (buf.length < 16 || sha256(buf) === expectedSha) return buf
  // If a CDN/proxy hands back raw Brotli wire bytes, expand them here so the
  // local mirror is plain raw kernel/rootfs data like the manifest expects.
  try {
    const out = zlib.brotliDecompressSync(buf)
    if (sha256(out) === expectedSha) return out
  } catch {}
  return buf
}

async function main() {
  const packDir = path.join(OUT_ROOT, packId)
  await fsp.mkdir(packDir, { recursive: true })

  console.log(`Fetching ${CDN}/${packId}/manifest.json -> ${packDir}`)
  const manifestRes = await fetch(`${CDN}/${packId}/manifest.json`, { headers: { 'accept-encoding': 'br' } })
  if (!manifestRes.ok) throw new Error(`manifest: HTTP ${manifestRes.status}`)
  const manifest = await manifestRes.json()
  await fsp.writeFile(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

  const entries = entriesFor(manifest)
  let totalBytes = 0
  let done = 0
  let next = 0
  const concurrency = 4

  const worker = async () => {
    while (next < entries.length) {
      const entry = entries[next++]
      const dst = path.join(packDir, entry.file)
      await fsp.mkdir(path.dirname(dst), { recursive: true })
      let buf = null
      if (!force && fs.existsSync(dst)) {
        const existing = await fsp.readFile(dst)
        if (!entry.sha256 || sha256(existing) === entry.sha256) {
          buf = existing
          console.log(`  cached ${entry.kind} ${entry.file} (${(buf.length / 1048576).toFixed(1)} MiB)`)
        }
      }
      if (!buf) {
        const url = `${CDN}/${packId}/${entry.file}`
        const t0 = Date.now()
        let raw = await download(url)
        raw = decodeIfBrotli(raw, entry.sha256)
        if (entry.sha256 && sha256(raw) !== entry.sha256) {
          throw new Error(`${entry.file}: sha256 mismatch (got ${sha256(raw)}, expected ${entry.sha256})`)
        }
        await fsp.writeFile(dst, raw)
        buf = raw
        console.log(`  downloaded ${entry.kind} ${entry.file} (${(buf.length / 1048576).toFixed(1)} MiB in ${Date.now() - t0} ms)`)
      }
      done += 1
      totalBytes += buf.length
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, worker))
  console.log(`Done: ${done} files, ${(totalBytes / 1048576).toFixed(1)} MiB -> ${packDir}`)
  console.log('Start the server and open http://127.0.0.1:5192/tinyarm.html')
}

main().catch((err) => {
  console.error(err?.stack || err)
  process.exit(1)
})
