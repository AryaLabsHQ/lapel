import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { writeOutput } from "../../src/build/output.ts"

test("only an empty or intact Lapel directory is replaceable, including nested files", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "output-"))
  const dir = join(temp.path, "dist")
  mkdirSync(dir)
  const page = join(dir, "content/page.js")
  const files = new Map([["content/page.js", "original"]])
  writeOutput(dir, files)
  writeFileSync(page, "user change")
  expect(() => writeOutput(dir, files)).toThrow(/modified/)
  expect(readFileSync(page, "utf8")).toBe("user change")
  writeFileSync(page, "original")
  writeOutput(dir, new Map([["worker.js", "new"]]))
  expect(existsSync(page)).toBe(false)
  writeFileSync(join(dir, "notes"), "keep me")
  expect(() => writeOutput(dir, files)).toThrow(/modified/)
  expect(readFileSync(join(dir, "notes"), "utf8")).toBe("keep me")
})

test("never follows symlinks to replace generated files or directories", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "output-"))
  const dir = join(temp.path, "dist")
  const files = new Map([["worker.js", "original"]])
  writeOutput(dir, files)
  const link = join(temp.path, "link")
  symlinkSync(dir, link)
  expect(() => writeOutput(link, files)).toThrow(/directory/)
  symlinkSync(join(dir, "worker.js"), join(dir, "other.js"))
  expect(() => writeOutput(dir, files)).toThrow(/link/)
  expect(readFileSync(join(link, "other.js"), "utf8")).toBe("original")
})

test("a staging failure leaves the previous build intact and no partial output", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "output-"))
  const dir = join(temp.path, "dist")
  writeOutput(dir, new Map([["worker.js", "last good build"]]))
  const files = new Map([
    ["worker.js", "partial replacement"],
    ["../outside", "unexpected file"],
  ])
  expect(() => writeOutput(dir, files)).toThrow(/Invalid output path/)
  expect(readFileSync(join(dir, "worker.js"), "utf8")).toBe("last good build")
  expect(readdirSync(temp.path)).toEqual(["dist"])
})
