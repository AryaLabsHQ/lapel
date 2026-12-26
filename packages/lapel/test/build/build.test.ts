import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createContext, Script } from "node:vm"
import { Effect } from "effect"
import { build } from "../../src/build/index.ts"
import * as Chrome from "../../src/chrome/index.ts"
import * as Extension from "../../src/extension.ts"
import { Mark } from "./page.ts"

const shortcut = Chrome.Command(
  "mark-page",
  {
    description: "Mark page",
    shortcut: { default: "Ctrl+Shift+Y" },
  },
  Mark,
)
const extension = Extension.make("Shortcut", { name: "Shortcut", version: "1.0.0" }, shortcut)

test("rebuilds a standalone worker and a classic script that initializes once per document", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "build-"))
  const outdir = join(temp.path, "dist")
  const read = (path: string) => readFileSync(join(outdir, path), "utf8")
  const graph = await Effect.runPromise(build(extension, { outdir }))
  const manifest = JSON.parse(read("manifest.json"))
  expect(manifest.background).toEqual({ service_worker: "worker.js", type: "module" })
  const command = graph.commands.find((c) => c.name === "mark-page")
  if (!command) throw new Error("Missing mark-page command")
  const worker = read(manifest.background.service_worker)
  const content = read(command.file)
  expect(worker).not.toContain("content module loaded")
  expect(content).not.toContain("import.meta")
  for (const source of [worker, content]) {
    expect(source).not.toContain(import.meta.dir)
    expect(source).not.toContain("file://")
    expect(source).not.toContain("eval(")
  }
  let receivers = 0
  const document = { title: "" }
  const context = createContext({
    chrome: {
      runtime: {
        onMessage: {
          addListener() {
            receivers++
          },
        },
      },
    },
    document,
  })
  const script = new Script(content)
  script.runInContext(context)
  script.runInContext(context)
  expect(document.title).toBe("content module loaded")
  expect(receivers).toBe(1)
  await Effect.runPromise(build(extension, { outdir }))
  expect(read(command.file)).toBe(content)
  expect(read("worker.js")).toBe(worker)
})

test("an unowned output directory raises BuildError without modifying user files", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "build-"))
  const path = join(temp.path, "manifest.json")
  writeFileSync(path, "existing manifest")
  const failure = await Effect.runPromise(Effect.flip(build(extension, { outdir: temp.path })))
  expect(failure).toMatchObject({ _tag: "BuildError", outdir: temp.path })
  expect(failure.message).toContain("unrecognized")
  expect(readFileSync(path, "utf8")).toBe("existing manifest")
})
