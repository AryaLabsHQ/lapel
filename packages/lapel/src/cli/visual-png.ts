import assert from "node:assert/strict"
import { crc32, inflateSync } from "node:zlib"
import { maxEdge, maxPixels, maxPngBytes } from "./visual-protocol.ts"

const signature = Buffer.from("89504e470d0a1a0a", "hex")

function paeth(left: number, above: number, corner: number) {
  const p = left + above - corner
  const a = Math.abs(p - left)
  const b = Math.abs(p - above)
  const c = Math.abs(p - corner)
  return a <= b && a <= c ? left : b <= c ? above : corner
}

// Decode only Chromium's non-interlaced 8-bit RGB(A) screenshots. In particular,
// never export a PNG carrying text, arbitrary ancillary data or a trailing file.
export function decodeScreenshot(png: Buffer) {
  assert(png.length <= maxPngBytes && png.subarray(0, 8).equals(signature))
  let offset = 8
  function chunk(kind: string) {
    const length = png.readUInt32BE(offset)
    const end = offset + length + 8
    assert(end + 4 <= png.length && png.toString("latin1", offset + 4, offset + 8) === kind)
    assert(crc32(png.subarray(offset + 4, end)) === png.readUInt32BE(end))
    const data = png.subarray(offset + 8, end)
    offset = end + 4
    return data
  }
  const header = chunk("IHDR")
  assert(header.length === 13 && header[8] === 8 && header.readUIntBE(10, 3) === 0)
  const width = header.readUInt32BE(0)
  const height = header.readUInt32BE(4)
  assert(width && height && width <= maxEdge && height <= maxEdge && width * height <= maxPixels)
  assert(header[9] === 2 || header[9] === 6)
  const channels = header[9] === 2 ? 3 : 4
  const chunks: Buffer[] = []
  while (offset < png.length - 12) {
    assert(chunks.length < 8192)
    chunks.push(chunk("IDAT"))
  }
  assert(chunks.length && chunk("IEND").length === 0 && offset === png.length)

  const compressed = Buffer.concat(chunks)
  const stride = width * channels + 1
  const size = stride * height
  // Bun returns the engine for info:true. Reject unconsumed bytes after the zlib stream.
  const { buffer, engine } = inflateSync(compressed, {
    info: true,
    maxOutputLength: size,
  }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
  assert(engine.bytesWritten === compressed.length && buffer.length === size)
  for (let row = 0; row < size; row += stride) {
    const filter = buffer.readUInt8(row)
    assert(filter <= 4)
    if (!filter) continue
    for (let i = row + 1; i < row + stride; i++) {
      const left = i > row + channels ? (buffer[i - channels] ?? 0) : 0
      const above = buffer[i - stride] ?? 0
      const corner = i > row + channels ? (buffer[i - stride - channels] ?? 0) : 0
      const predictor =
        filter === 1
          ? left
          : filter === 2
            ? above
            : filter === 3
              ? (left + above) >> 1
              : paeth(left, above, corner)
      buffer[i] = buffer.readUInt8(i) + predictor
    }
  }
  return { width, height, channels, stride, buffer }
}

type Image = ReturnType<typeof decodeScreenshot>

export function countDifferences(a: Image, b: Image, threshold: number) {
  if (a.width !== b.width || a.height !== b.height) return undefined
  const tolerance = threshold * 255
  let count = 0
  for (let row = 0; row < a.height; row++) {
    let i = row * a.stride + 1
    let j = row * b.stride + 1
    for (let x = 0; x < a.width; x++, i += a.channels, j += b.channels) {
      for (let channel = 0; channel < 4; channel++) {
        const xValue = channel < a.channels ? a.buffer.readUInt8(i + channel) : 255
        const yValue = channel < b.channels ? b.buffer.readUInt8(j + channel) : 255
        if (Math.abs(xValue - yValue) > tolerance) {
          count++
          break
        }
      }
    }
  }
  return count
}
