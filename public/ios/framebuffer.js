// The native listener holds an odd sequence number while changing the surface.
export function readFramebuffer(memory, state, previousFrame, pointerBits) {
  const buffer = memory.buffer
  const words = new Uint32Array(buffer, state, 8)
  const sequence = Atomics.load(words, 0)
  const [width, height, stride, low, frame] = words.slice(1, 6)
  if ((sequence & 1) || frame === previousFrame || !width || !height || width > 4096 || height > 4096) return null
  const high = pointerBits === 64 ? new Uint32Array(buffer, state + 166 * 4 + 4096, 1)[0] : 0
  const pixels = low + high * 2 ** 32
  if (!pixels || stride !== width * 4 || pixels + height * stride > buffer.byteLength) return null
  const data = new Uint8ClampedArray(new Uint8Array(buffer, pixels, height * stride))
  if (Atomics.load(words, 0) !== sequence) return null
  return { frame, width, height, data }
}
