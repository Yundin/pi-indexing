// Binary file detection, adapted from Kilo Code (MIT).
const BINARY_CHUNK_SIZE = 512
const MAX_NUL_BYTES = 8

export function isBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) return false
  const sample = buffer.subarray(0, Math.min(buffer.length, BINARY_CHUNK_SIZE))
  let nulCount = 0
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) {
      nulCount++
      if (nulCount > MAX_NUL_BYTES) return true
    }
  }
  return false
}
