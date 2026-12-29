import { expect, test } from "bun:test"
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempDisposableSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import { commitFixture } from "../../../../tests/agent-project.ts"
import { gitBaseline } from "../../src/cli/baseline.ts"
import { changePlan, loadInspection, saveBaseline } from "../../src/cli/change-select.ts"
import { dev } from "../../src/cli/dev/index.ts"
import { projectReport } from "../../src/cli/report.ts"
import { snapshot, sourceRevision } from "../../src/cli/revision.ts"

function project(root: string) {
  const app = join(root, "apps/extension")
  const shared = join(root, "packages/shared")
  const entry = join(app, "extension.ts")
  const scope = join(app, "node_modules/@fixture")
  mkdirSync(scope, { recursive: true })
  mkdirSync(shared, { recursive: true })
  symlinkSync(shared, join(scope, "shared"), "dir")
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
  )
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({
      name: "@fixture/extension",
      dependencies: { "@fixture/shared": "workspace:*" },
    }),
  )
  function exportsFor(policy: string) {
    writeFileSync(
      join(shared, "package.json"),
      JSON.stringify({
        name: "@fixture/shared",
        exports: {
          ".": "./resource.ts",
          "./policy": { browser: "./browser.ts", import: `./${policy}` },
          "./test/*": "./*.ts",
        },
      }),
    )
  }
  exportsFor("policy.ts")
  writeFileSync(
    join(shared, "resource.ts"),
    `
    import * as Chrome from "@lapeljs/core/chrome"
    export const Capture = Chrome.Worker("Capture", { entry: "./worker.ts" })
  `,
  )
  writeFileSync(join(shared, "policy.ts"), 'export { enabled } from "./capture"')
  writeFileSync(join(shared, "capture.ts"), "export const enabled = true")
  writeFileSync(join(shared, "browser.ts"), "export const enabled = false")
  writeFileSync(join(shared, "next.ts"), "export const enabled = false")
  writeFileSync(join(shared, "fixture.ts"), "export const value = 1")
  writeFileSync(
    entry,
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import { Capture } from "@fixture/shared"
    import { Reader } from "./reader.ts"
    export default Extension.make("Example", { name: "Example", version: "1" },
      Effect.gen(function* () { yield* Capture; yield* Reader }))
  `,
  )
  writeFileSync(
    join(app, "reader.ts"),
    `
    import { Effect } from "effect"
    import * as Chrome from "@lapeljs/core/chrome"
    export const Reader = Chrome.ContentScript("Reader", {
      entry: "./reader.ts", injection: "automatic", world: "isolated",
      matches: ["https://example.test/*"], runAt: "document_start"
    })
    export default Reader.implement(Effect.void)
  `,
  )
  writeFileSync(
    join(app, "worker.ts"),
    `
    import { Effect } from "effect"
    import { Capture } from "@fixture/shared"
    import { enabled } from "@fixture/shared/policy"
    export default Capture.implement(Effect.log(enabled))
  `,
  )
  writeFileSync(
    join(app, "cases.ts"),
    `
    import { Effect } from "effect"
    import { story } from "@lapeljs/core/testing"
    import { value } from "@fixture/shared/test/fixture"
    export const reader = story("Reader", import.meta.url, Effect.log(value))
  `,
  )
  writeFileSync(
    join(app, "capture.cases.ts"),
    `
    import { Effect } from "effect"
    import { story } from "@lapeljs/core/testing"
    export const capture = story("Capture", import.meta.url, Effect.void)
  `,
  )
  writeFileSync(
    join(app, "lapel.tests.ts"),
    `
    import { reader } from "./cases"
    import { capture } from "./capture.cases"
    export default [reader, capture]
  `,
  )
  return { entry, shared, exportsFor }
}

test("CLI root and workspace edits select the worker and its tests on a matching Git baseline", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared } = project(temp.path)
  commitFixture(temp, "package.json", "packages", "apps", ":(exclude)apps/extension/node_modules")
  const before = await loadInspection(entry, "chrome")
  expect(before.nodes).toContainEqual(
    expect.objectContaining({
      id: "Capture",
      definition: "../../packages/shared/resource.ts",
      implementation: "worker.ts",
    }),
  )
  saveBaseline(entry, "chrome", before)
  expect(changePlan(entry, "HEAD", "chrome", before).changed).toEqual([])
  const check = () => projectReport("check", entry, "changed")
  await check()
  appendFileSync(join(shared, "capture.ts"), "\n// refined policy")
  const delta = {
    changed: ["../../packages/shared/capture.ts"],
    affected: { ids: ["Capture"], tests: [{ id: "Capture" }] },
  }
  expect(await check()).toMatchObject(delta)
  expect(changePlan(entry, "HEAD", "chrome", await loadInspection(entry, "chrome"))).toMatchObject({
    ...delta,
    base: { graph: "known" },
  })
  appendFileSync(join(shared, "fixture.ts"), "\n// new case")
  expect(await check()).toMatchObject({
    changed: ["../../packages/shared/fixture.ts"],
    affected: { ids: ["Reader"], tests: [{ id: "Reader" }] },
  })
})

test("revisions use portable export paths and observe redirection in the running process", () => {
  using a = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  using b = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared, exportsFor } = project(a.path)
  const before = snapshot(entry)
  expect(before).toEqual(snapshot(project(b.path).entry))
  expect(before.importers["../../packages/shared/browser.ts"]).toEqual(["worker.ts"])
  expect(before.importers["../../packages/shared/policy.ts"]).toEqual(["worker.ts"])
  expect(before.importers["../../packages/shared/capture.ts"]).toEqual([
    "../../packages/shared/policy.ts",
  ])
  expect(Object.keys(before.files).some((path) => path.includes("node_modules"))).toBe(false)
  appendFileSync(join(shared, "next.ts"), "\n// inactive")
  expect(sourceRevision(entry)).toBe(before.revision)
  exportsFor("next.ts")
  const after = snapshot(entry)
  expect(after.importers["../../packages/shared/next.ts"]).toEqual(["worker.ts"])
  expect(after.revision).not.toBe(before.revision)
  expect(after.files["../../packages/shared/capture.ts"]).toBeUndefined()
  appendFileSync(join(shared, "next.ts"), "\n// active")
  expect(sourceRevision(entry)).not.toBe(after.revision)
})

test("a pnpm workspace tracks its packages without a workspaces field", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared } = project(temp.path)
  const config = join(temp.path, "pnpm-workspace.yaml")
  writeFileSync(join(temp.path, "package.json"), JSON.stringify({ private: true }))
  writeFileSync(config, "packages:\n  - apps/*\n  - 'packages/*'\n  - '!packages/ignored'\n")
  commitFixture(temp, ".", ":(exclude)apps/extension/node_modules")
  const before = snapshot(entry)
  expect(before.importers["../../packages/shared/capture.ts"]).toEqual([
    "../../packages/shared/policy.ts",
  ])
  expect(before.files).toHaveProperty(["../../pnpm-workspace.yaml"])
  const inspection = await loadInspection(entry, "chrome")
  expect(changePlan(entry, "HEAD", "chrome", inspection).changed).toEqual([])
  appendFileSync(join(shared, "capture.ts"), "\n// refined policy")
  expect(sourceRevision(entry)).not.toBe(before.revision)
  // An edit in progress leaves the workspace unknown and must not stop the watcher.
  writeFileSync(config, "packages: [")
  expect(() => snapshot(entry)).not.toThrow()
})

test("browser-only workspace exports are tracked without visiting installed or excluded packages", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared } = project(temp.path)
  const modules = join(temp.path, "apps/extension/node_modules")
  writeFileSync(
    join(temp.path, "package.json"),
    JSON.stringify({
      workspaces: { packages: ["apps/*", "packages/*", "!packages/ignored"] },
    }),
  )
  writeFileSync(
    join(shared, "package.json"),
    JSON.stringify({
      name: "@fixture/shared",
      exports: { "./only": { browser: "./browser.ts" } },
    }),
  )
  const ignored = join(temp.path, "packages/ignored")
  const installed = join(modules, "installed")
  for (const folder of [ignored, installed]) {
    mkdirSync(folder)
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({ name: "ignored", exports: "./index.ts" }),
    )
    writeFileSync(join(folder, "index.ts"), 'import "./private.ts"')
    writeFileSync(join(folder, "private.ts"), "export const value = 1")
  }
  symlinkSync(ignored, join(modules, "ignored"), "dir")
  writeFileSync(entry, 'import "@fixture/shared/only"; import "ignored"; import "installed"')
  const before = snapshot(entry)
  expect(before.importers["../../packages/shared/browser.ts"]).toContain("extension.ts")
  for (const folder of [ignored, installed])
    appendFileSync(join(folder, "private.ts"), "\n// ignored")
  expect(sourceRevision(entry)).toBe(before.revision)
  appendFileSync(join(shared, "browser.ts"), "\n// visible")
  expect(sourceRevision(entry)).not.toBe(before.revision)
})

test.each([
  { main: "./node.ts", browser: "./browser.ts" },
  { main: "./node.ts", module: "./browser.ts" },
  { main: "./node.ts", browser: { "./node.ts": "./browser.ts" } },
  { exports: "./index.ts", browser: { "./node.ts": "./browser.ts" } },
  {
    exports: "./index.ts",
    imports: { "#platform": { browser: "./browser.ts", default: "./node.ts" } },
  },
])("workspace resolution covers browser and runtime routes in %j", async (fields) => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared } = project(temp.path)
  writeFileSync(entry, 'import value from "@fixture/shared"; console.log(value)')
  writeFileSync(
    join(shared, "package.json"),
    JSON.stringify({ name: "@fixture/shared", ...fields }),
  )
  writeFileSync(
    join(shared, "index.ts"),
    "imports" in fields ? 'export {default} from "#platform"' : 'export {default} from "./node"',
  )
  writeFileSync(join(shared, "node.ts"), 'export default "runtime-input"')
  writeFileSync(join(shared, "browser.ts"), 'export default "browser-input"')
  const before = snapshot(entry)
  const build = await Bun.build({ entrypoints: [entry], target: "browser" })
  expect(await build.outputs[0]?.text()).toContain("browser-input")
  expect(before.files["../../packages/shared/node.ts"]).toBeDefined()
  expect(before.files["../../packages/shared/browser.ts"]).toBeDefined()
  appendFileSync(join(shared, "browser.ts"), "\n// browser edit")
  expect(sourceRevision(entry)).not.toBe(before.revision)
})

test("workspace imports track CSS, local aliases and the current package config without pulling in type outputs", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared } = project(temp.path)
  writeFileSync(
    entry,
    'import "./theme.css"; import value from "@fixture/shared"; console.log(value)',
  )
  writeFileSync(join(temp.path, "apps/extension/theme.css"), '@import "@fixture/shared/theme";')
  writeFileSync(
    join(shared, "package.json"),
    JSON.stringify({
      name: "@fixture/shared",
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./index.ts" },
        "./theme": "./theme.css",
      },
      browser: { "./unused.ts": "./unused-browser.ts" },
    }),
  )
  mkdirSync(join(shared, "dist"))
  writeFileSync(join(shared, "dist/index.d.ts"), "export default 1")
  writeFileSync(join(shared, "unused-browser.ts"), "export default 2")
  writeFileSync(join(shared, "theme.css"), '@import "./colors.css";')
  writeFileSync(join(shared, "colors.css"), "body { color: rebeccapurple; }")
  writeFileSync(join(shared, "index.ts"), 'export { default } from "@/platform"')
  function configure(folder: string) {
    mkdirSync(join(shared, folder))
    writeFileSync(join(shared, folder, "platform.ts"), `export default "${folder}-input"`)
    writeFileSync(
      join(shared, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "@/*": [`./${folder}/*`] } } }),
    )
  }
  configure("initial")
  const build = await Bun.build({ entrypoints: [entry], target: "browser", metafile: true })
  expect(Object.keys(build.metafile?.inputs ?? {}).some((key) => key.endsWith("colors.css"))).toBe(
    true,
  )
  expect(await build.outputs[0]?.text()).toContain("initial-input")
  const before = snapshot(entry)
  for (const file of ["theme.css", "colors.css", "tsconfig.json", "initial/platform.ts"])
    expect(before.files[`../../packages/shared/${file}`]).toBeDefined()
  for (const file of ["dist/index.d.ts", "unused-browser.ts"])
    appendFileSync(join(shared, file), "\n// unrelated")
  expect(sourceRevision(entry)).toBe(before.revision)
  configure("updated")
  const after = snapshot(entry)
  expect(after.files["../../packages/shared/updated/platform.ts"]).toBeDefined()
  expect(after.files["../../packages/shared/initial/platform.ts"]).toBeUndefined()
  appendFileSync(join(shared, "updated/platform.ts"), "\n// changed")
  expect(sourceRevision(entry)).not.toBe(after.revision)
})

test("overlapping workspace aliases track every candidate including Bun's more specific browser input", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared } = project(temp.path)
  writeFileSync(entry, 'import label from "@fixture/shared"; console.log(label)')
  writeFileSync(join(shared, "resource.ts"), 'export { default } from "@/ui/button"')
  writeFileSync(
    join(shared, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { paths: { "@/*": ["./src/*"], "@/ui/*": ["./ui/*"] } },
    }),
  )
  const folders = ["src/ui", "ui"]
  for (const folder of folders) {
    mkdirSync(join(shared, folder), { recursive: true })
    writeFileSync(join(shared, folder, "button.ts"), `export default "${folder}-button"`)
  }
  const build = await Bun.build({ entrypoints: [entry], target: "browser" })
  expect(await build.outputs[0]?.text()).toContain('"ui-button"')
  for (const folder of folders) {
    const before = snapshot(entry)
    expect(before.importers[`../../packages/shared/${folder}/button.ts`]).toEqual([
      "../../packages/shared/resource.ts",
    ])
    appendFileSync(join(shared, folder, "button.ts"), "\n// edited")
    expect(sourceRevision(entry)).not.toBe(before.revision)
  }
})

test("Git verification still rejects paths outside declared packages", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry } = project(temp.path)
  writeFileSync(join(temp.path, "private.ts"), "export const secret = true")
  appendFileSync(entry, '\nimport "../../private.ts"')
  commitFixture(temp, "package.json")
  expect(() => gitBaseline(entry, "HEAD")).toThrow("project-relative")
})

test("a deleted workspace module cannot make a Git comparison look unchanged", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared } = project(temp.path)
  writeFileSync(join(shared, "capture.js"), "export const enabled = false")
  commitFixture(temp, "package.json", "packages", "apps", ":(exclude)apps/extension/node_modules")
  renameSync(join(shared, "capture.ts"), join(shared, ".removed"))
  const current = snapshot(entry)
  expect(current.files["../../packages/shared/capture.js"]).toBeDefined()
  const base = gitBaseline(entry, "HEAD")
  expect(base.files["../../packages/shared/capture.ts"]).toBeDefined()
  expect(base.revision).not.toBe(current.revision)
})

test("the tracked guide alias adds no input and must remain an unimported, plain document", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "guide-"))
  const entry = join(temp.path, "extension.ts")
  const guide = join(temp.path, "AGENTS.md")
  const alias = join(temp.path, "CLAUDE.md")
  writeFileSync(entry, "export default 1")
  writeFileSync(guide, "Extension guide")
  symlinkSync("AGENTS.md", alias)
  commitFixture(temp, ".")
  const base = () => gitBaseline(entry, "HEAD")
  expect(base().revision).toBe(sourceRevision(entry))
  expect(Object.keys(base().files)).toEqual(["AGENTS.md", "extension.ts"])
  appendFileSync(guide, "\nUpdated")
  expect(base().revision).not.toBe(sourceRevision(entry))
  chmodSync(guide, 0o755)
  expect(base).toThrow("unsupported symlink")
  chmodSync(guide, 0o644)
  writeFileSync(entry, 'import text from "./CLAUDE.md" with { type: "text" }; export default text')
  expect(base).toThrow("unsupported symlink")
  writeFileSync(entry, "export default 1")
  renameSync(alias, join(temp.path, ".old"))
  symlinkSync("../AGENTS.md", alias)
  expect(base).toThrow("unsupported symlink")
})

test("a tracked root Markdown alias can sort before its target", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "guide-"))
  const entry = join(temp.path, "extension.ts")
  writeFileSync(entry, "export default 1")
  writeFileSync(join(temp.path, "Guide.md"), "Extension guide")
  symlinkSync("Guide.md", join(temp.path, "Contributing.md"))
  commitFixture(temp, ".")
  expect(Object.keys(gitBaseline(entry, "HEAD").files).sort()).toEqual(["Guide.md", "extension.ts"])
})

test("a safe-looking working tree cannot mask a Git link outside the project", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "guide-"))
  const entry = join(temp.path, "extension.ts")
  const alias = join(temp.path, "CLAUDE.md")
  writeFileSync(entry, "export default 1")
  writeFileSync(join(temp.path, "AGENTS.md"), "Extension guide")
  symlinkSync("../AGENTS.md", alias)
  commitFixture(temp, ".")
  renameSync(alias, join(temp.path, ".old"))
  symlinkSync("AGENTS.md", alias)
  expect(() => gitBaseline(entry, "HEAD")).toThrow("unsupported symlink")
})

test("dev polling rebuilds after a workspace-only edit before browser startup", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "workspace-"))
  const { entry, shared } = project(temp.path)
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  let attempts = 0
  const fiber = Effect.runFork(
    dev({
      entry,
      outdir: join(temp.path, "output"),
      async rebuild(signal) {
        if (++attempts === 1) {
          first.resolve()
          throw new Error("Skip initial installation")
        }
        second.resolve()
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()))
      },
    }),
  )
  try {
    await first.promise
    appendFileSync(join(shared, "capture.ts"), "\n// edited")
    await second.promise
    expect(attempts).toBe(2)
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber))
  }
})
