import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { crc32, deflateRawSync } from "node:zlib"
import { zipSync } from "fflate"
import { writeOutput } from "../../src/build/output.ts"
import { archive } from "../../src/cli/archive.ts"
import { extractPrevious } from "../../src/cli/previous-zip.ts"
import { digest } from "../../src/cli/revision.ts"

const manifest = {
  manifest_version: 3,
  minimum_chrome_version: "106",
  name: "Previous",
  version: "1",
  permissions: [],
} as const
const metadata = Buffer.from(JSON.stringify(manifest))
const message = "Cannot verify the previous extension ZIP"

async function extract(source: string, destination: string, pin: string) {
  const previous = process.env.LAPEL_PREVIOUS_ZIP
  process.env.LAPEL_PREVIOUS_ZIP = source
  try {
    await extractPrevious(destination, pin)
  } finally {
    if (previous === undefined) delete process.env.LAPEL_PREVIOUS_ZIP
    else process.env.LAPEL_PREVIOUS_ZIP = previous
  }
}

function zip(...names: string[]) {
  return Buffer.from(
    zipSync({
      "manifest.json": metadata,
      ...Object.fromEntries(names.map((name) => [name, Buffer.from("asset")])),
    }),
  )
}

async function reject(bytes: Buffer, pin = digest(bytes)) {
  using temp = mkdtempDisposableSync(join(tmpdir(), "previous-"))
  const source = join(temp.path, "CANARY.zip")
  const destination = join(temp.path, "extension")
  writeFileSync(source, bytes)
  await expect(extract(source, destination, pin)).rejects.toThrow(new Error(message))
  expect(existsSync(destination)).toBe(false)
  expect(existsSync(join(temp.path, "escape"))).toBe(false)
}

test("imports Lapel output byte for byte without the inventory and refuses to reuse a destination", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "previous-"))
  const built = join(temp.path, "built")
  const destination = join(temp.path, "extension")
  const files = new Map([
    ["manifest.json", metadata],
    ["icons/icon.png", Buffer.of(255, 0, 10)],
  ])
  writeOutput(built, files)
  const source = archive(built, manifest)
  const pin = digest(readFileSync(source))
  await extract(source, destination, pin)
  for (const [name, bytes] of files) expect(readFileSync(join(destination, name))).toEqual(bytes)
  expect(existsSync(join(destination, ".lapel"))).toBe(false)
  await expect(extract(source, destination, pin)).rejects.toThrow(message)
})

test("handles stored and empty files", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "previous-"))
  const source = join(temp.path, "package.zip")
  const destination = join(temp.path, "extension")
  const bytes = zipSync({ "manifest.json": [metadata, { level: 0 }], "empty.js": Buffer.alloc(0) })
  writeFileSync(source, bytes)
  await extract(source, destination, digest(bytes))
  expect(readFileSync(join(destination, "manifest.json"))).toEqual(metadata)
  expect(readFileSync(join(destination, "empty.js"))).toHaveLength(0)
})

test("imports the zero-date, deflated ZIP 2.0 layout used by WXT 0.21.4 (zero-zip)", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "previous-"))
  const source = join(temp.path, "wxt.zip")
  const destination = join(temp.path, "extension")
  const bytes = zip()
  const central = bytes.readUInt32LE(bytes.length - 6)
  // zero-zip omits extra fields and leaves both DOS timestamps at zero.
  bytes.writeUInt32LE(0, 10)
  bytes.writeUInt32LE(0, central + 12)
  writeFileSync(source, bytes)
  await extract(source, destination, digest(bytes))
  expect(readFileSync(join(destination, "manifest.json"))).toEqual(metadata)
})

type Entry = readonly [name: string, contents: Buffer | null, attributes?: number]

/** The layout JSZip writes: "version needed" 1.0 and an empty stored record for each folder. */
function jszip(entries: readonly Entry[], needed: (index: number) => number = () => 10) {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [index, [name, contents, attributes = contents ? 0 : 0x10]] of entries.entries()) {
    const body = contents ? deflateRawSync(contents) : Buffer.alloc(0)
    const shared = Buffer.alloc(26)
    shared.writeUInt16LE(needed(index), 0)
    shared.writeUInt16LE(contents ? 8 : 0, 4)
    shared.writeUInt32LE(contents ? crc32(contents) : 0, 10)
    shared.writeUInt32LE(body.length, 14)
    shared.writeUInt32LE(contents?.length ?? 0, 18)
    shared.writeUInt16LE(name.length, 22)
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(attributes, 6)
    tail.writeUInt32LE(offset, 10)
    const record = [Buffer.from("PK\x03\x04"), shared, Buffer.from(name), body]
    local.push(...record)
    central.push(Buffer.from("PK\x01\x02\x14\x00"), shared, tail, Buffer.from(name))
    offset += Buffer.concat(record).length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.write("PK\x05\x06")
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}

const main: Entry = ["manifest.json", metadata]
const asset = Buffer.from("asset")

test("imports the folder records and version 1.0 layout of earlier WXT releases", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "previous-"))
  const source = join(temp.path, "wxt.zip")
  const destination = join(temp.path, "extension")
  const bytes = jszip([
    main,
    ["assets/", null],
    ["assets/fonts/", null],
    ["assets/fonts/a.woff2", asset],
    ["empty/", null],
  ])
  writeFileSync(source, bytes)
  await extract(source, destination, digest(bytes))
  expect(readFileSync(join(destination, "manifest.json"))).toEqual(metadata)
  expect(readFileSync(join(destination, "assets/fonts/a.woff2"))).toEqual(asset)
  expect(readdirSync(join(destination, "empty"))).toEqual([])
})

test.each<[string, readonly Entry[]]>([
  ["escapes", [["../escape/", null]]],
  ["is absolute", [["/escape/", null]]],
  ["traverses", [["assets/../escape/", null]]],
  ["has an empty part", [["assets//", null]]],
  ["is only a slash", [["/", null]]],
  ["is hidden", [[".git/", null]]],
  ["is nested too deeply", [["a/".repeat(17), null]]],
  [
    "repeats",
    [
      ["assets/", null],
      ["assets/", null],
    ],
  ],
  [
    "repeats in another case",
    [
      ["assets/", null],
      ["Assets/", null],
    ],
  ],
  [
    "follows its contents",
    [
      ["assets/a.js", asset],
      ["assets/", null],
    ],
  ],
  [
    "replaces a file",
    [
      ["assets", asset],
      ["assets/", null],
    ],
  ],
  [
    "is replaced by a file",
    [
      ["assets/", null],
      ["assets", asset],
    ],
  ],
  ["has contents", [["assets/", asset, 0x10]]],
  ["lacks the directory bit", [["assets/", null, 0]]],
  ["has no trailing slash", [["assets", null]]],
  ["is a file with the directory bit", [["a.js", asset, 0x10]]],
  ["has Unix directory attributes", [["assets/", null, 0x41ed0010]]],
  ["is a symlink", [["assets/", null, 0xa1ff0010]]],
  ["is a file symlink", [["a.js", asset, 0xa1ff0000]]],
  ["is hidden by its attributes", [["assets/", null, 0x12]]],
])("rejects a version 1.0 record that %s", async (_, entries) => {
  await reject(jszip([main, ...entries]))
})

test("rejects folders in the 2.0 layout, mixed or unknown versions and bad folder metadata", async () => {
  const entries: readonly Entry[] = [main, ["assets/", null]]
  await reject(jszip(entries, () => 20))
  await reject(jszip([main, ["a.js", asset]], (index) => (index ? 20 : 10)))
  await reject(jszip([main, ["a.js", asset]], (index) => (index ? 10 : 20)))
  await reject(jszip([main], () => 45))
  await reject(jszip([["assets/", null]]))
  const original = jszip(entries)
  const local = original.indexOf("assets/") - 30
  const central = original.lastIndexOf("assets/") - 46
  // Deflated, a CRC, a compressed size, a size and a flag, agreed on by both records.
  for (const [offset, value] of [
    [8, 8],
    [14, 1],
    [18, 1],
    [22, 1],
    [6, 1],
  ] as const) {
    const bytes = Buffer.from(original)
    bytes.writeUInt8(value, local + offset)
    bytes.writeUInt8(value, central + offset + 2)
    await reject(bytes)
  }
})

test("one directory supplies independent ZIPs selected and verified by digest", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "previous-"))
  const first = zip("first.js")
  const second = zip("second.js")
  writeFileSync(join(temp.path, `${digest(first)}.zip`), first)
  writeFileSync(join(temp.path, `${digest(second)}.zip`), second)
  for (const [name, bytes] of [
    ["first", first],
    ["second", second],
  ] as const) {
    const destination = join(temp.path, name)
    await extract(temp.path, destination, digest(bytes))
    expect(readFileSync(join(destination, `${name}.js`), "utf8")).toBe("asset")
  }
  const destination = join(temp.path, "failed")
  const missing = digest("absent")
  await expect(extract(temp.path, destination, missing)).rejects.toThrow(message)
  writeFileSync(join(temp.path, `${missing}.zip`), first)
  await expect(extract(temp.path, destination, missing)).rejects.toThrow(message)
  expect(existsSync(destination)).toBe(false)
})

test("directory imports reject malformed pins and links to either directory or file", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "previous-"))
  const directory = join(temp.path, "packages")
  const destination = join(temp.path, "extension")
  const bytes = zip()
  const pin = digest(bytes)
  const source = join(temp.path, `${pin}.zip`)
  const link = join(temp.path, "alias")
  mkdirSync(directory)
  writeFileSync(source, bytes)
  symlinkSync(temp.path, link, "dir")
  symlinkSync(source, join(directory, `${pin}.zip`))
  for (const invalid of [
    `../${pin}`,
    pin.slice(1),
    pin.toUpperCase(),
    `${pin}.zip`,
    "g".repeat(64),
  ]) {
    await expect(extract(directory, destination, invalid)).rejects.toThrow(message)
  }
  await expect(extract(directory, destination, pin)).rejects.toThrow(message)
  await expect(extract(link, destination, pin)).rejects.toThrow(message)
  await expect(extract(`${link}/`, destination, pin)).rejects.toThrow(message)
  if (process.platform === "linux") {
    await expect(extract(join(link, `${pin}.zip`), destination, pin)).rejects.toThrow(message)
  }
  expect(existsSync(destination)).toBe(false)
})

test("rejects missing, non-regular, linked and oversized inputs and mismatched pins", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "previous-"))
  const source = join(temp.path, "package.zip")
  const destination = join(temp.path, "extension")
  const bytes = zip()
  const pin = digest(bytes)
  const link = join(temp.path, "link")
  await expect(extract(source, destination, pin)).rejects.toThrow(message)
  await expect(extract(temp.path, destination, pin)).rejects.toThrow(message)
  writeFileSync(source, bytes)
  symlinkSync(source, link)
  await expect(extract(link, destination, pin)).rejects.toThrow(message)
  truncateSync(source, 32 * 1024 * 1024 + 1)
  await expect(extract(source, destination, pin)).rejects.toThrow(message)
  expect(existsSync(destination)).toBe(false)
  await reject(bytes, digest("another package"))
})

test.each([
  "../escape",
  "dir/../escape",
  "./file",
  "/absolute",
  "C:/windows",
  "dir\\file",
  "dir//file",
  "dir/",
  "bad\0name",
  ".hidden",
  "file.",
  "é",
  "x".repeat(241),
  `${"a/".repeat(16)}file`,
])("rejects unsafe or unsupported name %j", async (name) => {
  await reject(zip(name))
})

test("rejects case aliases and file/directory conflicts in either order", async () => {
  await reject(zip("Manifest.json"))
  await reject(zip("A/file", "a/other"))
  await reject(zip("a", "a/other"))
  await reject(zip("a/other", "A"))
  await reject(Buffer.from(zipSync({ "sub/manifest.json": metadata })))
})

test("rejects duplicate records even when both names are identical", async () => {
  const duplicate = zip("fileA", "fileB")
  duplicate.write("fileA", duplicate.indexOf("fileB"))
  duplicate.write("fileA", duplicate.lastIndexOf("fileB"))
  await reject(duplicate)
})

test("rejects a valid deflate stream followed by unconsumed bytes inside the entry", async () => {
  const original = zip()
  const directory = original.readUInt32LE(original.length - 6)
  const padded = Buffer.concat([
    original.subarray(0, directory),
    Buffer.of(0),
    original.subarray(directory),
  ])
  const size = original.readUInt32LE(18) + 1
  padded.writeUInt32LE(size, 18)
  padded.writeUInt32LE(size, directory + 1 + 20)
  padded.writeUInt32LE(directory + 1, padded.length - 6)
  await reject(padded)
})

test("requires exact, contiguous local and central records, matching CRCs and bounded output", async () => {
  const original = zip()
  const directory = original.readUInt32LE(original.length - 6)
  const mutations = [
    (b: Buffer) => b.writeUInt32LE(0xa1ff0000, directory + 38), // symlink
    (b: Buffer) => b.writeUInt32LE(1, directory + 42), // wrong local offset
    (b: Buffer) => b.write("X", directory + 46), // different names
    (b: Buffer) => b.writeUInt16LE(1, 6), // different flags
    (b: Buffer) => b.writeUInt16LE(1, directory + 30), // extra field
    (b: Buffer) => b.writeUInt16LE(1, b.length - 2), // missing comment
    (b: Buffer) => b.writeUInt32LE(0, b.length - 10), // wrong directory size
  ]
  for (const change of mutations) {
    const bytes = Buffer.from(original)
    change(bytes)
    await reject(bytes)
  }
  for (const [offset, value] of [
    [6, 1],
    [8, 99],
    [14, 0],
    [22, 1],
    [22, 16 * 1024 * 1024 + 1],
  ] as const) {
    const bytes = Buffer.from(original)
    const method = offset < 14 ? "writeUInt16LE" : "writeUInt32LE"
    bytes[method](value, offset)
    bytes[method](value, directory + offset + 2)
    await reject(bytes)
  }
  await reject(original.subarray(0, -1))
  await reject(Buffer.concat([original, Buffer.of(0)]))
  await reject(zip(...Array.from({ length: 2048 }, (_, i) => String(i))))
})
