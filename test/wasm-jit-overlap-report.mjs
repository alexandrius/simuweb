import { readFileSync } from 'node:fs'

const logPath = process.argv[2]
if (!logPath) throw new Error('Usage: node test/wasm-jit-overlap-report.mjs HARNESS_LOG')

const prefix = 'WASM_JIT_OVERLAP '
const byWorker = new Map()
let sampledMisses = 0
for (const line of readFileSync(logPath, 'utf8').split('\n')) {
  if (!line.startsWith(prefix)) continue
  const { core, fingerprints } = JSON.parse(line.slice(prefix.length))
  const seen = byWorker.get(core) ?? new Set()
  for (const fingerprint of fingerprints) seen.add(fingerprint)
  byWorker.set(core, seen)
  sampledMisses += fingerprints.length
}

let uniquePerWorker = 0
const workersPerFingerprint = new Map()
for (const seen of byWorker.values()) {
  uniquePerWorker += seen.size
  for (const fingerprint of seen) {
    workersPerFingerprint.set(fingerprint, (workersPerFingerprint.get(fingerprint) ?? 0) + 1)
  }
}
if (!uniquePerWorker) throw new Error('No complete JIT overlap batches in the log')

const sharedFingerprints = [...workersPerFingerprint.values()].filter(count => count > 1).length
const repeatedAcrossWorkers = uniquePerWorker - workersPerFingerprint.size
console.log(JSON.stringify({
  sampledMisses,
  uniquePerWorker,
  uniqueAcrossWorkers: workersPerFingerprint.size,
  sharedFingerprints,
  repeatedAcrossWorkers,
  repeatedShareOfWorkerUnique: repeatedAcrossWorkers / uniquePerWorker,
  uniqueByWorker: Object.fromEntries([...byWorker].map(([core, seen]) => [core, seen.size])),
}, null, 2))
