#!/usr/bin/env node
// Generate the LDAPR instruction site list consumed by scripts/live-guest/fixldapr2.
//
// kwemu does not implement ARMv8.3 LDAPR/LDAPRB/LDAPRH/LDAPR(W). Hot loops in
// the simulator runtime (notably GPUCompiler's libLLVM inside
// MTLCompilerService) trap SIGILL on those instructions; each trap in Darling
// goes through the Linux signal handler and costs ~4 darlingserver RPC
// round-trips, starving the guest. fixldapr2 patches mapped processes in place
// to the stronger LDAR equivalents using this list.
//
// Each line is:
//   r:<path-relative-to-RuntimeRoot>\t<file-offset-decimal>\t<old-word-hex>\t<new-word-hex>
// or (for host-built dylibs in the work share):
//   w:<name-in-work>\t<file-offset-decimal>\t<old-word-hex>\t<new-word-hex>
//
// Usage:
//   node scripts/gen-ldapr-sites.mjs [--runtime <RuntimeRoot>] [--work <work>] [--out <file>]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf('--' + name)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def
}
const RUNTIME = opt('runtime', process.env.SIMUWEB_RUNTIME_ROOT || path.join(ROOT, '.simuweb-x86/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.3.simruntime/Contents/Resources/RuntimeRoot'))
const WORK = opt('work', process.env.LIVE_WORK || path.join(ROOT, '.simuweb-x86/work'))
const OUT = opt('out', path.join(ROOT, 'scripts/live-guest/ldapr-sites.txt'))

// ARMv8.3 LDAPR family -> ARMv8 LDAR equivalent (same size and Rt/Rn).
const PATTERNS = new Map([
  [0x38bfc000, 0x08dffc00], // LDAPRB -> LDARB
  [0x78bfc000, 0x48dffc00], // LDAPRH -> LDARH
  [0xb8bfc000, 0x88dffc00], // LDAPR Wt -> LDAR Wt
  [0xf8bfc000, 0xc8dffc00], // LDAPR Xt -> LDAR Xt
])
const OPCODE_MASK = 0xfffffc00
const CPU_TYPE_ARM64 = 0x0100000c
const LC_SEGMENT_64 = 0x19
const S_ATTR_PURE_INSTRUCTIONS = 0x80000000
const S_ATTR_SOME_INSTRUCTIONS = 0x00000400

function readAt(fd, pos, len) {
  const b = Buffer.allocUnsafe(len)
  const n = fs.readSync(fd, b, 0, len, pos)
  return n === len ? b : b.subarray(0, n)
}

// Return the arm64 Mach-O slice offset + the load-command bytes for a file.
function machoArm64Slice(fd, fileSize) {
  const head = readAt(fd, 0, 4)
  if (head.length < 4) return null
  const magicLE = head.readUInt32LE(0)
  const magicBE = head.readUInt32BE(0)
  if (magicLE === 0xfeedfacf) {
    const hdr = readAt(fd, 0, 32)
    if (hdr.readUInt32LE(4) !== CPU_TYPE_ARM64) return null
    return { sliceOff: 0, ncmds: hdr.readUInt32LE(16), sizeofcmds: hdr.readUInt32LE(20), hdrSize: 32 }
  }
  if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
    const nfat = readAt(fd, 4, 4).readUInt32BE(0)
    const entSize = magicBE === 0xcafebabf ? 32 : 20
    if (nfat > 64) return null
    const tab = readAt(fd, 8, nfat * entSize)
    for (let i = 0; i < nfat; i++) {
      const off = i * entSize
      const cputype = tab.readUInt32BE(off)
      if (cputype !== CPU_TYPE_ARM64) continue
      const sliceOff = magicBE === 0xcafebabf
        ? Number(tab.readBigUInt64BE(off + 8))
        : tab.readUInt32BE(off + 8)
      const hdr = readAt(fd, sliceOff, 32)
      if (hdr.length < 32 || hdr.readUInt32LE(0) !== 0xfeedfacf) return null
      return { sliceOff, ncmds: hdr.readUInt32LE(16), sizeofcmds: hdr.readUInt32LE(20), hdrSize: 32 }
    }
  }
  return null
}

function instructionSections(fd, slice) {
  const cmdBytes = readAt(fd, slice.sliceOff + slice.hdrSize, slice.sizeofcmds)
  const out = []
  let p = 0
  for (let c = 0; c < slice.ncmds && p + 8 <= cmdBytes.length; c++) {
    const cmd = cmdBytes.readUInt32LE(p)
    const cmdsize = cmdBytes.readUInt32LE(p + 4)
    if (cmdsize < 8 || p + cmdsize > cmdBytes.length) break
    if (cmd === LC_SEGMENT_64 && cmdsize >= 72) {
      const nsects = cmdBytes.readUInt32LE(p + 64)
      let s = p + 72
      for (let k = 0; k < nsects && s + 80 <= p + cmdsize; k++, s += 80) {
        const sectname = cmdBytes.toString('latin1', s, s + 16).replace(/\0.*$/, '')
        const segname = cmdBytes.toString('latin1', s + 16, s + 32).replace(/\0.*$/, '')
        const size = Number(cmdBytes.readBigUInt64LE(s + 40))
        const offset = cmdBytes.readUInt32LE(s + 48)
        const flags = cmdBytes.readUInt32LE(s + 64)
        const attrs = flags & ~0xff
        if (!(attrs & (S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS))) continue
        if (size === 0 || offset === 0) continue
        out.push({ sectname, segname, offset: slice.sliceOff + offset, size })
      }
    }
    p += cmdsize
  }
  return out
}

const SEARCH_TAILS = [0x38, 0x78, 0xb8, 0xf8]
const SEARCH_PATS = SEARCH_TAILS.map((b3) => Buffer.from([0xbf, b3]))

// Scan an instruction section for ARMv8.3 LDAPR words. Native Buffer.indexOf
// finds the rare 0xBF,<size-opcode> suffix quickly; only a few thousand
// candidates reach the decoder even for the multi-GB shared cache.
function scanInstructionBuffer(buf, baseOffset, prefix, out) {
  for (const pat of SEARCH_PATS) {
    let pos = 0
    while ((pos = buf.indexOf(pat, pos)) >= 0) {
      const start = pos - 2
      pos += 1
      if (start < 0) continue
      const abs = baseOffset + start
      if ((abs & 3) !== 0) continue
      const b1 = buf[start + 1]
      if (b1 < 0xc0 || b1 > 0xc3) continue
      const w = buf.readUInt32LE(start)
      const baseOp = (w & OPCODE_MASK) >>> 0
      const repl = PATTERNS.get(baseOp)
      if (repl === undefined) continue
      const nw = (repl | (w & 0x3ff)) >>> 0
      out.push(`${prefix}\t${abs}\t${(w >>> 0).toString(16).padStart(8, '0')}\t${nw.toString(16).padStart(8, '0')}`)
    }
  }
}

function scanMachO(file, prefix) {
  let fd
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size < 32) return []
    fd = fs.openSync(file, 'r')
    const slice = machoArm64Slice(fd, st.size)
    if (!slice) return []
    const out = []
    for (const sec of instructionSections(fd, slice)) {
      if (sec.offset + sec.size > st.size) continue
      const buf = readAt(fd, sec.offset, Math.floor(sec.size / 4) * 4)
      if (buf.length >= 4) scanInstructionBuffer(buf, sec.offset, prefix, out)
    }
    return out
  } catch {
    return []
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
}

// The dyld shared cache is an optimized image container rather than a plain
// Mach-O file. Its .map lists each image's __TEXT range; parse each image's
// Mach-O header at that address and scan only its instruction sections (same
// result as the runtime binaries, without touching literal pools).
function scanSharedCache(runtimeRoot, out) {
  const dir = path.join(runtimeRoot, 'System/Library/Caches/com.apple.dyld')
  const mapFile = path.join(dir, 'dyld_sim_shared_cache_arm64.map')
  if (!fs.existsSync(mapFile)) return 0
  const main = 'dyld_sim_shared_cache_arm64'
  const mapLines = fs.readFileSync(mapFile, 'latin1').split(/\r?\n/)
  const exMaps = []
  for (const l of mapLines) {
    const m = /^mapping\s+(\S+)\s+\S+\s+(0x[0-9A-Fa-f]+)\s+->\s+(0x[0-9A-Fa-f]+)/.exec(l)
    if (m && m[1] === 'EX') exMaps.push([BigInt(m[2]), BigInt(m[3])])
  }
  if (!exMaps.length) return 0
  const images = []
  let cur = null
  for (const l of mapLines) {
    if (l.startsWith('/')) { cur = l; continue }
    const m = /__TEXT\s+(0x[0-9A-Fa-f]+)\s+->\s+(0x[0-9A-Fa-f]+)/.exec(l)
    if (!m || !cur) continue
    const s = BigInt(m[1]), e = BigInt(m[2])
    for (let idx = 0; idx < exMaps.length; idx++) {
      const [ms, me] = exMaps[idx]
      if (s >= ms && s < me) {
        images.push({ path: cur, idx, s, e: e < me ? e : me })
        cur = null
        break
      }
    }
  }
  const files = exMaps.map((_, idx) => idx === 0 ? main : `${main}.${String(idx).padStart(2, '0')}`)
  const fds = files.map((name) => {
    const f = path.join(dir, name)
    try { return fs.openSync(f, 'r') } catch { return null }
  })
  let total = 0
  try {
    for (const img of images) {
      const fd = fds[img.idx]
      if (fd === null) continue
      const exStart = exMaps[img.idx][0]
      const hdrOff = Number(img.s - exStart)
      const hdr = readAt(fd, hdrOff, 32)
      if (hdr.length < 32 || hdr.readUInt32LE(0) !== 0xfeedfacf) continue
      const ncmds = hdr.readUInt32LE(16), sizeofcmds = hdr.readUInt32LE(20)
      const cmds = readAt(fd, hdrOff + 32, sizeofcmds)
      const prefix = `r:System/Library/Caches/com.apple.dyld/${files[img.idx]}`
      let p = 0
      for (let c = 0; c < ncmds && p + 8 <= cmds.length; c++) {
        const cmd = cmds.readUInt32LE(p)
        const cmdsize = cmds.readUInt32LE(p + 4)
        if (cmdsize < 8 || p + cmdsize > cmds.length) break
        if (cmd === LC_SEGMENT_64 && cmdsize >= 72) {
          const nsects = cmds.readUInt32LE(p + 64)
          let s = p + 72
          for (let k = 0; k < nsects && s + 80 <= p + cmdsize; k++, s += 80) {
            const addr = cmds.readBigUInt64LE(s + 32)
            const size = Number(cmds.readBigUInt64LE(s + 40))
            const flags = cmds.readUInt32LE(s + 64)
            const attrs = flags & ~0xff
            if (!(attrs & (S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS))) continue
            if (size <= 0 || addr < exStart) continue
            const fo = Number(addr - exStart)
            if (fo + size > imgSize(fd)) continue
            const buf = readAt(fd, fo, Math.floor(size / 4) * 4)
            if (buf.length >= 4) {
              const before = out.length
              scanInstructionBuffer(buf, fo, prefix, out)
              total += out.length - before
            }
          }
        }
        p += cmdsize
      }
    }
  } finally {
    for (const fd of fds) if (fd !== null) try { fs.closeSync(fd) } catch {}
  }
  return total
}

const fdSizeCache = new Map()
function imgSize(fd) {
  if (!fdSizeCache.has(fd)) fdSizeCache.set(fd, fs.fstatSync(fd).size)
  return fdSizeCache.get(fd)
}

function walk(dir, rel, cb) {
  let ents
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const ent of ents) {
    const abs = path.join(dir, ent.name)
    const r = rel ? rel + '/' + ent.name : ent.name
    if (ent.isSymbolicLink()) continue
    if (ent.isDirectory()) walk(abs, r, cb)
    else if (ent.isFile()) cb(abs, r)
  }
}

const lines = []
let files = 0
let total = 0
const perFile = []
walk(RUNTIME, '', (abs, rel) => {
  const sites = scanMachO(abs, 'r:' + rel)
  if (!sites.length) return
  files++
  total += sites.length
  perFile.push([rel, sites.length])
  for (const line of sites) lines.push(line)
})
{
  const before = lines.length
  scanSharedCache(RUNTIME, lines)
  const n = lines.length - before
  if (n) {
    total += n
    files++
    perFile.push(['dyld_sim_shared_cache_arm64*', n])
  }
}

// Host-built dylibs copied into the guest work share (keep only direct
// children of WORK so the w: prefix resolves unambiguously).
try {
  for (const name of fs.readdirSync(WORK).sort()) {
    if (!name.endsWith('.dylib')) continue
    const abs = path.join(WORK, name)
    if (!fs.statSync(abs).isFile()) continue
    const sites = scanMachO(abs, 'w:' + name)
    if (!sites.length) continue
    files++
    total += sites.length
    perFile.push([name, sites.length])
    for (const line of sites) lines.push(line)
  }
} catch {}

lines.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, lines.join('\n') + (lines.length ? '\n' : ''))
const top = perFile.sort((a, b) => b[1] - a[1]).slice(0, 12)
console.error(`LDAPR_SITES files=${files} sites=${total} out=${OUT}`)
for (const [name, n] of top) console.error(`  ${n}\t${name}`)
