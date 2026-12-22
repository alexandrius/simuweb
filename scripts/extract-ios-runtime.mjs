#!/usr/bin/env node
// Extract a local copy of an installed iOS Simulator runtime into
// .simuweb-x86/iosruntime (gitignored) and write a pinned inode/device map
// (KWINO1) for it.
//
// Why the map: the warm snapshot remembers 9p inode/device identity for runtime
// files it has mapped. Restoring the same snapshot against a runtime copy with
// fresh inode numbers (or another mount's st_dev) makes guest processes SIGBUS
// on lazy page faults. The browser server serves the extracted copy using the
// original identities from this map, so no Apple disk image needs to stay
// mounted.
//
// Usage:
//   node scripts/extract-ios-runtime.mjs [options]
//     --version <v>     Simulator version (default: 27.3)
//     --build <build>   Prefer a source runtime with this ProductBuildVersion
//     --source <path>   RuntimeRoot or .simruntime bundle to copy from
//     --out <dir>       Destination .simruntime bundle
//     --map <file>      Destination inode map (default: .simuweb-x86/iosruntime-<version>-inodes.bin)
//     --dev <u32>       Override st_dev recorded in the map (to match an older snapshot)
//     --force           Re-copy even if the destination runtime exists
//     --map-only        Only (re)generate the inode map
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf('--' + name)
  if (i < 0) return def
  const v = args[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}
const flag = (name) => args.includes('--' + name)
const version = opt('version', '27.3')
const build = opt('build', null)
const relRuntime = `Library/Developer/CoreSimulator/Profiles/Runtimes/iOS ${version}.simruntime`
const runtimeRootOf = (p) => (fs.existsSync(path.join(p, 'Contents/Resources/RuntimeRoot')) ? path.join(p, 'Contents/Resources/RuntimeRoot') : p)
const buildOf = (root) => {
  try {
    const out = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :ProductBuildVersion', path.join(root, 'System/Library/CoreServices/SystemVersion.plist')], { encoding: 'utf8' })
    return (out.stdout || '').trim()
  } catch { return '' }
}
const candidates = [
  `/tmp/opencode/iosruntime/${relRuntime}/Contents/Resources/RuntimeRoot`,
  ...(() => {
    const base = '/Library/Developer/CoreSimulator/Volumes'
    try {
      return fs.readdirSync(base).sort().reverse()
        .map((d) => path.join(base, d, relRuntime, 'Contents/Resources/RuntimeRoot'))
    } catch { return [] }
  })(),
  ...(() => {
    const base = '/private/var/run/com.apple.security.cryptexd/mnt'
    try {
      return fs.readdirSync(base)
        .filter((d) => d.startsWith('com.apple.iPhoneOS.SimulatorRuntime-'))
        .sort()
        .map((d) => path.join(base, d, relRuntime, 'Contents/Resources/RuntimeRoot'))
    } catch { return [] }
  })(),
]
let source = opt('source', null)
if (source) source = runtimeRootOf(path.resolve(source))
else {
  const existing = candidates.filter((p) => fs.existsSync(p))
  source = (build && existing.find((p) => buildOf(p) === build)) || existing[0]
  if (!source) {
    console.error(`No iOS ${version} Simulator runtime found. Install it or pass --source <RuntimeRoot|.simruntime>.`)
    process.exit(1)
  }
}
const simruntime = path.resolve(source, '../../..')
const dest = opt('out', path.join(ROOT, '.simuweb-x86/iosruntime', relRuntime))
const mapFile = opt('map', path.join(ROOT, `.simuweb-x86/iosruntime-${version}-inodes.bin`))
console.log(`source=${source}`)
console.log(`  build=${buildOf(source)} dev=${fs.lstatSync(source).dev}`)
console.log(`dest=${dest}`)

if (!flag('map-only') && (flag('force') || !fs.existsSync(dest))) {
  if (flag('force')) fs.rmSync(dest, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  console.log('copying runtime with ditto (this takes a few minutes for ~800k files)...')
  const t0 = Date.now()
  const r = spawnSync('ditto', [simruntime, dest], { stdio: 'inherit' })
  if (r.status !== 0) { console.error(`ditto failed (${r.status})`); process.exit(r.status || 1) }
  console.log(`copied in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
}

// Build the pinned inode/device map from the source tree.
const t1 = Date.now()
const entries = []
let rootDev = 0
const walk = (dir, rel) => {
  const st = fs.lstatSync(dir)
  if (!rel) rootDev = st.dev
  entries.push([rel || '/', st.ino])
  if (st.isDirectory()) {
    let names
    try { names = fs.readdirSync(dir) } catch { return }
    for (const name of names) walk(path.join(dir, name), rel + '/' + name)
  }
}
walk(source, '')
entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
const dev = opt('dev', null) !== null ? Number(opt('dev')) : rootDev
const bufs = []
const head = Buffer.alloc(16)
head.write('KWINO1\0\0', 0, 'binary')
head.writeUInt32LE(dev >>> 0, 8)
head.writeUInt32LE(entries.length, 12)
bufs.push(head)
for (const [p, ino] of entries) {
  const pb = Buffer.from(p, 'utf8')
  const b = Buffer.allocUnsafe(6 + pb.length)
  b.writeUInt32LE(ino >>> 0, 0)
  b.writeUInt16LE(pb.length, 4)
  pb.copy(b, 6)
  bufs.push(b)
}
fs.mkdirSync(path.dirname(mapFile), { recursive: true })
fs.writeFileSync(mapFile, Buffer.concat(bufs))
console.log(`ino map=${mapFile} entries=${entries.length} dev=${dev} bytes=${fs.statSync(mapFile).size} (${((Date.now() - t1) / 1000).toFixed(1)}s)`)
