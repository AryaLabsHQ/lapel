import { expect, test } from "bun:test"
import { mkdirSync, mkdtempDisposableSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { build } from "../../src/build/index.ts"
import { readOutput } from "../../src/build/output.ts"
import * as Chrome from "../../src/chrome/index.ts"
import * as Extension from "../../src/extension.ts"
import { Mark } from "../build/page.ts"

const extension = Extension.make("Icons", { name: "Icons", version: "1.0.0" }, Effect.void)
const shortcut = Chrome.Command("mark-page", { description: "Mark page" }, Mark)
const app = Extension.make("Shortcut", { name: "Shortcut", version: "1" }, shortcut)

test.each(["Content/logo.png", "CONTENT", "Worker.js/icon.png"])(
  "rejects ambiguous generated file or directory prefixes in public/%s",
  async (name) => {
    using temp = mkdtempDisposableSync(join(import.meta.dir, "assets-"))
    const outdir = join(temp.path, "dist")
    const publicDir = join(temp.path, "public")
    mkdirSync(dirname(join(publicDir, name)), { recursive: true })
    writeFileSync(join(publicDir, name), "conflict")
    const error = await Effect.runPromise(Effect.flip(build(app, { publicDir, outdir })))
    expect(error.message).toContain("Conflicting output")
  },
)

test("an asset can share the exact generated directory name", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "assets-"))
  const outdir = join(temp.path, "dist")
  const publicDir = join(temp.path, "public")
  mkdirSync(join(publicDir, "content"), { recursive: true })
  writeFileSync(join(publicDir, "content/logo.png"), "icon")
  await Effect.runPromise(build(app, { publicDir, outdir }))
  const files = readOutput(outdir)
  expect(files.has("content/Page.js")).toBe(true)
  expect(files.has("content/logo.png")).toBe(true)
})

test("build copies public assets byte for byte, omits hidden files and removes obsolete assets", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "assets-"))
  const outdir = join(temp.path, "dist")
  const publicDir = join(temp.path, "public")
  mkdirSync(join(publicDir, "images"), { recursive: true })
  const asset = join(publicDir, "images/icon.png")
  const bytes = Uint8Array.of(0, 0xff, 12, 0x89)
  writeFileSync(asset, bytes)
  writeFileSync(join(publicDir, ".env"), "hidden")
  const compile = build(extension, { publicDir, outdir })
  await Effect.runPromise(compile)
  const files = readOutput(outdir)
  expect([...files.keys()].sort()).toEqual(["images/icon.png", "manifest.json"])
  expect(files.get("images/icon.png")).toEqual(Buffer.from(bytes))
  unlinkSync(asset)
  await Effect.runPromise(compile)
  expect([...readOutput(outdir).keys()]).toEqual(["manifest.json"])
  writeFileSync(join(outdir, "loose.txt"), "unowned")
  expect(() => readOutput(outdir)).toThrow(/modified/)
})

test("collisions and links cannot replace a valid build or include external files", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "assets-"))
  const outdir = join(temp.path, "dist")
  const publicDir = join(temp.path, "public")
  const compile = build(extension, { publicDir, outdir })
  await Effect.runPromise(compile)
  const before = readOutput(outdir)
  mkdirSync(publicDir)
  const collision = join(publicDir, "Manifest.JSON")
  writeFileSync(collision, "conflict")
  expect((await Effect.runPromise(Effect.flip(compile))).message).toContain("Conflicting")
  unlinkSync(collision)
  symlinkSync(outdir, join(publicDir, "link"))
  expect((await Effect.runPromise(Effect.flip(compile))).message).toContain("regular public asset")
  expect(readOutput(outdir)).toEqual(before)
})
