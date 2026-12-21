const MH_MAGIC_64 = 0xfeedfacf
const CPU_TYPE_ARM64 = 0x0100000c
const MH_EXECUTE = 2
const PLATFORM_IOSSIMULATOR = 7
const LC_SEGMENT_64 = 0x19
const LC_UNIXTHREAD = 0x05
const LC_BUILD_VERSION = 0x32
const fileLimit = 8 * 1024 * 1024
const imageStart = 0x41000000
const imageEnd = 0x43000000
const metadata = new Set([0x02, 0x0b, 0x1b, 0x1d, 0x26, 0x29, 0x2a])

export function loadMachO(bytes) {
  if (bytes.length < 32 || bytes.length > fileLimit) throw new Error('Invalid Mach-O file size.')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u32 = offset => view.getUint32(offset, true)
  function u64(offset) {
    const value = view.getBigUint64(offset, true)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Mach-O address exceeds the loader range.')
    return Number(value)
  }
  if (u32(0) !== MH_MAGIC_64 || u32(4) !== CPU_TYPE_ARM64 || u32(8) !== 0 || u32(12) !== MH_EXECUTE) {
    throw new Error('Use a thin ARM64 Mach-O executable.')
  }
  const count = u32(16)
  const end = 32 + u32(20)
  if (count > 256 || end > bytes.length) throw new Error('Invalid Mach-O load-command table.')

  const segments = []
  let offset = 32
  let entry, version
  for (let index = 0; index < count; index++) {
    if (offset + 8 > end) throw new Error('Truncated Mach-O load command.')
    const command = u32(offset)
    const size = u32(offset + 4)
    if (size < 8 || size % 8 || offset + size > end) throw new Error('Invalid Mach-O load-command size.')
    if (command === LC_SEGMENT_64) {
      if (size < 72 || size !== 72 + 80 * u32(offset + 64)) throw new Error('Invalid Mach-O segment command.')
      const address = u64(offset + 24)
      const capacity = u64(offset + 32)
      const source = u64(offset + 40)
      const length = u64(offset + 48)
      const protection = u32(offset + 60)
      if (capacity < length || source > bytes.length || length > bytes.length - source || protection > 7) {
        throw new Error('Invalid Mach-O segment bounds.')
      }
      const sectionCount = u32(offset + 64)
      for (let section = 0; section < sectionCount; section++) {
        if (u32(offset + 72 + 80 * section + 60)) throw new Error('Mach-O relocations require a linker.')
      }
      const name = String.fromCharCode(...bytes.subarray(offset + 8, offset + 24)).split('\0', 1)[0]
      if (name === '__PAGEZERO') {
        if (address || source || length || protection || capacity > imageStart) throw new Error('Invalid Mach-O page-zero segment.')
      } else {
        if (!capacity || address < imageStart || capacity > imageEnd - address) throw new Error('Mach-O segment falls outside the guest image range.')
        segments.push({ address, capacity, source, length, protection })
      }
    } else if (command === LC_UNIXTHREAD) {
      if (entry !== undefined || size !== 288 || u32(offset + 8) !== 6 || u32(offset + 12) !== 68) {
        throw new Error('Expected one ARM64 thread entry point.')
      }
      entry = u64(offset + 272)
    } else if (command === LC_BUILD_VERSION) {
      if (version !== undefined || size < 24 || size !== 24 + 8 * u32(offset + 20) || u32(offset + 8) !== PLATFORM_IOSSIMULATOR) {
        throw new Error('The executable must target iOS Simulator.')
      }
      version = u32(offset + 12)
    } else if (!metadata.has(command)) {
      throw new Error(`Unsupported Mach-O load command 0x${command.toString(16)}.`)
    }
    offset += size
  }
  if (offset !== end || version === undefined) throw new Error('Missing iOS Simulator build metadata.')
  if (entry === undefined || entry % 4 || !segments.some(({ address, length, protection }) =>
    (protection & 4) && entry >= address && entry + 4 <= address + length)) {
    throw new Error('Mach-O entry point must be in executable code.')
  }

  segments.sort((a, b) => a.address - b.address)
  const base = segments[0].address
  let limit = base
  for (const segment of segments) {
    if (segment.address < limit) throw new Error('Mach-O segments overlap.')
    limit = segment.address + segment.capacity
  }
  if (limit - base > fileLimit) throw new Error('Mach-O memory image exceeds the loader limit.')
  const image = new Uint8Array(limit - base)
  for (const { address, source, length } of segments) {
    image.set(bytes.subarray(source, source + length), address - base)
  }
  return { image, base, limit, entry, minimum: [version >>> 16, (version >>> 8) & 255, version & 255].join('.') }
}
