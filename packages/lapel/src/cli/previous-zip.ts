import assert from "node:assert/strict"
import { constants, mkdirSync, writeFileSync } from "node:fs"
import { lstat, open, readlink } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { crc32, inflateRawSync } from "node:zlib"
import { digest } from "./revision.ts"

const MiB = 1024 * 1024
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

async function pinnedBytes(expected: string) {
  const setting = process.env.LAPEL_PREVIOUS_ZIP
  assert(setting && typeof expected === "string" && /^[0-9a-f]{64}$/.test(expected))
  const source = resolve(setting)
  const entry = await lstat(source)
  if (entry.isFile()) return readZip(source, expected)
  assert(entry.isDirectory())
  const directory = await open(source, readFlags | constants.O_DIRECTORY)
  try {
    // Anchor the Linux runner's lookup to the opened directory even if it is renamed.
    const root = process.platform === "linux" ? `/proc/self/fd/${directory.fd}` : source
    const name = `${expected}.zip`
    const path = join(root, name)
    assert((await lstat(path)).isFile())
    return await readZip(path, expected, join(source, name))
  } finally {
    await directory.close()
  }
}

async function readZip(source: string, expected: string, configuredPath = source) {
  const file = await open(source, readFlags)
  try {
    // O_NOFOLLOW covers the leaf. Reject links in runner path ancestors before reading.
    if (process.platform === "linux") {
      assert((await readlink(`/proc/self/fd/${file.fd}`)) === configuredPath)
    }
    const stat = await file.stat()
    assert(stat.isFile() && stat.size >= 22 && stat.size <= 32 * MiB)
    // Bound the actual read even if the file grows after stat.
    const bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes)
    assert(bytesRead === stat.size)
    const zip = bytes.subarray(0, bytesRead)
    assert(digest(zip) === expected)
    return zip
  } finally {
    await file.close()
  }
}

function reserve(name: string, paths: Map<string, string>, folder: boolean) {
  const parts = (folder ? name.slice(0, -1) : name).split("/")
  assert(parts.length <= 16)
  let prefix = ""
  for (const [index, part] of parts.entries()) {
    assert(/^[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*$/.test(part) && !part.endsWith("."))
    const path = prefix + part
    const parent = index + 1 < parts.length
    const directory = parent || folder
    const key = path.toLowerCase()
    const previous = paths.get(key)
    prefix = `${path}/`
    // A folder's own record comes once, before anything inside it.
    assert(previous === undefined || (parent && previous === prefix))
    paths.set(key, directory ? prefix : path)
  }
}

function inflate(data: Buffer, size: number) {
  // Bun supports zlib's info result, but @types/node only declares the default Buffer result.
  const result = inflateRawSync(data, {
    info: true,
    maxOutputLength: Math.max(1, size),
  }) as unknown as {
    buffer: Buffer
    engine: { bytesWritten: number }
  }
  assert(result.engine.bytesWritten === data.length)
  return result.buffer
}

// Support the single-disk ZIP 2.0 layout of WXT 0.21.4 (zero-zip) and Lapel, and the one earlier WXT
// releases wrote with JSZip: "version needed" 1.0 on every record and an empty record per folder.
// This is not a general JSZip importer.
// Walk both tables in lockstep so no hidden records, aliases or overlapping ranges survive.
function unpack(zip: Buffer) {
  const end = zip.length - 22
  const count = zip.readUInt16LE(end + 10)
  const directory = zip.readUInt32LE(end + 16)
  assert(zip.readUInt32LE(end) === 0x06054b50 && zip.readUInt32LE(end + 4) === 0)
  assert(count > 0 && count <= 2048 && count === zip.readUInt16LE(end + 8))
  assert(directory + zip.readUInt32LE(end + 12) === end && zip.readUInt16LE(end + 20) === 0)

  const needed = zip.readUInt16LE(4)
  assert(needed === 20 || needed === 10)
  const files = new Map<string, Buffer | null>()
  const paths = new Map<string, string>()
  let local = 0
  let central = directory
  let total = 0
  for (let index = 0; index < count; index++) {
    assert(central + 46 <= end && zip.readUInt32LE(central) === 0x02014b50)
    assert(zip.readUInt32LE(central + 42) === local && zip.readUInt32LE(local) === 0x04034b50)
    // Require identical version, flags, method, timestamp, CRC, sizes and lengths.
    assert(zip.subarray(local + 4, local + 30).equals(zip.subarray(central + 6, central + 32)))
    assert(zip.readUInt16LE(central + 4) === 20 && zip.readUInt32LE(local + 4) === needed)
    // No extra fields, comments, multi-disk references or attributes (including symlinks), except
    // the DOS directory bit on a folder.
    assert(zip.subarray(central + 30, central + 38).every((byte) => byte === 0))
    const attributes = zip.readUInt32LE(central + 38)
    const folder: boolean = needed === 10 && attributes === 0x10
    assert(folder || attributes === 0)

    const method = zip.readUInt16LE(local + 8)
    const compressed = zip.readUInt32LE(local + 18)
    const size = zip.readUInt32LE(local + 22)
    const length = zip.readUInt16LE(local + 26)
    const data = local + 30 + length
    total += size
    assert((method === 0 || method === 8) && size <= 16 * MiB && total <= 64 * MiB)
    assert(length <= 240 && central + 46 + length <= end && data + compressed <= directory)
    const nameBytes = zip.subarray(local + 30, data)
    assert(nameBytes.equals(zip.subarray(central + 46, central + 46 + length)))
    const name = nameBytes.toString("latin1")
    assert(name.endsWith("/") === folder)
    reserve(name, paths, folder)
    const body = zip.subarray(data, data + compressed)
    const contents = method === 0 ? body : inflate(body, size)
    assert(contents.length === size && crc32(contents) === zip.readUInt32LE(local + 14))
    if (folder) assert(method === 0 && compressed === 0 && size === 0)
    files.set(name, folder ? null : contents)
    local = data + compressed
    central += 46 + length
  }
  assert(local === directory && central === end && files.has("manifest.json"))
  return files
}

/** The caller owns a private temporary parent. The destination must not exist. */
export async function extractPrevious(destination: string, expectedSha256: string): Promise<void> {
  try {
    const files = unpack(await pinnedBytes(expectedSha256))
    mkdirSync(destination, { mode: 0o700 })
    for (const [name, contents] of files) {
      const path = join(destination, name)
      if (!contents) {
        mkdirSync(path, { recursive: true, mode: 0o700 })
        continue
      }
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, contents, { flag: "wx", mode: 0o600 })
    }
  } catch {
    throw new Error("Cannot verify the previous extension ZIP")
  }
}
