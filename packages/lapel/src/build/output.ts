import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve, sep } from "node:path"

// Recompute from the actual tree. Never trust paths supplied by a previous build.
function inventory(root: string, contents?: Map<string, Uint8Array>) {
  const files: string[] = []
  function visit(dir: string) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        files.push(`${path}/`)
        visit(path)
      } else if (!entry.isFile()) {
        throw new Error(`Unexpected link or special file in output directory: ${path}`)
      } else if (path !== ".lapel") {
        const bytes = readFileSync(join(root, path))
        contents?.set(path.split(sep).join("/"), bytes)
        const hash = new Bun.CryptoHasher("sha256").update(bytes)
        files.push(`${path}:${hash.digest("hex")}`)
      }
    }
  }
  visit("")
  return JSON.stringify(files.sort())
}

function verifyOutput(root: string, contents?: Map<string, Uint8Array>) {
  const current = lstatSync(root, { throwIfNoEntry: false })
  if (!current) return false
  if (!current.isDirectory()) throw new Error(`Expected an output directory at ${root}`)
  if (readdirSync(root).length === 0) return false
  const record = join(root, ".lapel")
  if (
    !lstatSync(record, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(record, "utf8") !== inventory(root, contents)
  ) {
    throw new Error(`Refusing to replace unrecognized or modified output at ${root}`)
  }
  return true
}

export function readOutput(outdir: string) {
  const files = new Map<string, Uint8Array>()
  if (!verifyOutput(resolve(outdir), files)) throw new Error(`No build found at ${outdir}`)
  return files
}

export function writeOutput(outdir: string, files: ReadonlyMap<string, string | Uint8Array>) {
  const root = resolve(outdir)
  const parent = dirname(root)
  mkdirSync(parent, { recursive: true })
  const stage = mkdtempSync(join(parent, ".lapel-stage-"))
  try {
    for (const [name, contents] of files) {
      const path = resolve(stage, name)
      if (!path.startsWith(stage + sep)) throw new Error(`Invalid output path: ${name}`)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, contents, { flag: "wx" })
    }
    writeFileSync(join(stage, ".lapel"), inventory(stage), { flag: "wx" })
    if (!verifyOutput(root)) {
      renameSync(stage, root)
      return
    }
    const previous = mkdtempSync(join(parent, ".lapel-previous-"))
    renameSync(root, previous)
    try {
      renameSync(stage, root)
    } catch (error) {
      renameSync(previous, root)
      throw error
    }
    rmSync(previous, { recursive: true })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
