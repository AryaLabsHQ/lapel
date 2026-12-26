import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { zipSync } from "fflate"
import { readOutput } from "../build/output.ts"

export function archive(outdir: string) {
  const files = readOutput(outdir)
  const names = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const entries = Object.fromEntries(names)
  // ZIP stores dates in local time. Pin the same calendar fields in every timezone.
  const bytes = zipSync(entries, { mtime: new Date(2000, 0, 1) })
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 12)
  const path = `${outdir}-${hash}.zip`
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (!current) {
    writeFileSync(path, bytes, { flag: "wx" })
  } else if (!current.isFile() || !readFileSync(path).equals(bytes)) {
    throw new Error(`Refusing to overwrite ${path}`)
  }
  return path
}
