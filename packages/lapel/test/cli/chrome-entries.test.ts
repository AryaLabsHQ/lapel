import { expect, test } from "bun:test"
import {
  appendFileSync,
  mkdtempDisposableSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  cleanPlan,
  loadInspection,
  saveBaseline,
  selectChanges,
} from "../../src/cli/change-select.ts"
import { projectReport } from "../../src/cli/report.ts"
import { snapshot } from "../../src/cli/revision.ts"
import { verify } from "../../src/cli/verify.ts"

const site = "https://example.test/*"
const hosts = { [site]: "Read articles" }

function project(path: string) {
  const entry = join(path, "extension.ts")
  writeFileSync(
    entry,
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import { Capture, Reader } from "./resources.ts"
    export default Extension.make("Notes", { name: "Notes", version: "1" },
      Effect.gen(function* () { yield* Capture; yield* Reader }))
  `,
  )
  writeFileSync(
    join(path, "resources.ts"),
    `
    import * as Chrome from "@lapeljs/core/chrome"
    export const Capture = Chrome.Worker("Capture", {
      entry: "./worker.ts", permissions: { storage: "Store articles" }, hosts: ${JSON.stringify(hosts)}
    })
    export const Reader = Chrome.ContentScript("Reader", {
      entry: "./reader.ts", injection: "automatic", world: "isolated",
      matches: ["${site}"], runAt: "document_start"
    })
  `,
  )
  for (const [file, id] of [
    ["worker.ts", "Capture"],
    ["reader.ts", "Reader"],
  ] as const) {
    writeFileSync(
      join(path, file),
      `
      import { Effect } from "effect"
      import { ${id} } from "./resources.ts"
      export default ${id}.implement(Effect.die("PRIVATE"))
    `,
    )
  }
  return entry
}

test("inspection resolves worker charges and automatic injection without exposing module URLs", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "entries-"))
  const entry = project(temp.path)
  const graph = await projectReport("inspect", entry)
  expect(graph).toMatchObject({
    ok: true,
    worker: { entry: "worker.ts", hosts },
    permissions: { storage: ["Capture: Store articles"] },
    scripts: [{ entry: "reader.ts", actions: [] }],
  })
  expect(JSON.stringify(graph)).not.toContain(temp.path)
  expect(JSON.stringify(graph)).not.toContain("file:")
  expect(await projectReport("inspect", entry, "Capture")).toMatchObject({
    type: "Chrome.Worker",
    host: "worker",
    definition: "resources.ts",
    implementation: "worker.ts",
    permissions: ["storage"],
    permissionReasons: { storage: "Store articles" },
    hostPermissions: hosts,
  })
  expect(await projectReport("inspect", entry, "Reader")).toMatchObject({
    type: "Browser.ContentScript",
    host: "content",
    implementation: "reader.ts",
    permissions: [],
    automatic: { matches: [site], runAt: "document_start" },
  })
})

test("check and verification distinguish worker hosts from script matches and track entry edits", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "entries-"))
  const entry = project(temp.path)
  const check = () => projectReport("check", entry, "changed")
  const inspection = await loadInspection(entry, "chrome")
  const base = { ref: "HEAD", commit: "1".repeat(40), ...snapshot(entry) }
  saveBaseline(entry, "chrome", inspection)
  expect(cleanPlan(entry, "chrome", inspection)).toMatchObject({
    coverage: { unverifiedEntries: ["Capture", "Reader"] },
    hostPermissions: { added: null, removed: null, reasons: { before: null, after: hosts } },
  })
  expect(await check()).toMatchObject({
    permissions: { added: ["storage"] },
    hostPermissions: { added: [site], removed: [] },
  })
  appendFileSync(join(temp.path, "worker.ts"), "\n// edited\n")
  expect(await check()).toMatchObject({
    changed: ["worker.ts"],
    affected: { ids: ["Capture"], permissions: ["storage"] },
    coverage: { unverifiedEntries: ["Capture"] },
  })
  const resources = join(temp.path, "resources.ts")
  const replacement = "https://other.test/*"
  writeFileSync(resources, readFileSync(resources, "utf8").replace(site, replacement))
  const delta = {
    added: [replacement],
    removed: [site],
    reasons: { before: hosts, after: { [replacement]: "Read articles" } },
  }
  expect(await check()).toMatchObject({ hostPermissions: delta })
  const next = await loadInspection(entry, "chrome")
  expect(selectChanges(entry, "chrome", next, base)).toMatchObject({
    base: { graph: "known" },
    hostPermissions: delta,
    permissions: { added: [], removed: [] },
  })
  expect(next.nodes.find((node) => node.id === "Reader")?.automatic?.matches).toEqual([site])
})

test("inspection reports an activation, and editing it affects only its script", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "entries-"))
  const entry = project(temp.path)
  const resources = join(temp.path, "resources.ts")
  const declare = (load: string) =>
    writeFileSync(
      resources,
      readFileSync(resources, "utf8").replace(
        /entry: "\.\/reader\.ts",.*/,
        `entry: "./reader.ts", activation: { entry: "./start.ts", load: "${load}" }, injection: "automatic", world: "isolated",`,
      ),
    )
  declare("inline")
  const start = join(temp.path, "start.ts")
  writeFileSync(
    start,
    `
    import * as Activation from "@lapeljs/core/chrome/activation"
    import { Effect } from "effect"
    export default Activation.make(({ start }) => Effect.sync(start))
  `,
  )
  const activation = { entry: "start.ts", load: "inline" }
  expect(await projectReport("inspect", entry)).toMatchObject({
    ok: true,
    scripts: [{ entry: "reader.ts", activation }],
  })
  expect(await projectReport("inspect", entry, "Reader")).toMatchObject({ activation })
  // The first check records the revision that the next one compares against.
  expect(await projectReport("check", entry, "changed")).toMatchObject({ ok: true })
  appendFileSync(start, "\n// edited\n")
  expect(await projectReport("check", entry, "changed")).toMatchObject({
    changed: ["start.ts"],
    affected: { ids: ["Reader"] },
  })

  // The worker has no scripting permission, so the extension cannot inject for itself.
  declare("worker")
  const refused = await projectReport("inspect", entry)
  expect(refused).toMatchObject({
    ok: false,
    code: "LAPEL_ACTIVATION",
    resource: "Reader",
    field: "permissions",
    next: "bun lapel api Activation.make --json",
  })
  expect(JSON.stringify(refused)).not.toContain(temp.path)
})

test("worker host grants preserve the popup trigger and separate unverified startup effects", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "entries-"))
  const entry = project(temp.path)
  writeFileSync(
    entry,
    `
    import { Extension } from "@lapeljs/core"
    import { Effect } from "effect"
    import { Capture, Panel, Reader } from "./resources.ts"
    export default Extension.make("Notes", { name: "Notes", version: "1" },
      Effect.gen(function* () { yield* Capture; yield* Reader; yield* Panel }))
  `,
  )
  appendFileSync(
    join(temp.path, "resources.ts"),
    `
    export const Panel = Chrome.Popup("Panel", { entry: "./panel.ts", title: "Notes" })
  `,
  )
  writeFileSync(
    join(temp.path, "panel.ts"),
    `
    import { Effect } from "effect"
    import { Panel } from "./resources.ts"
    export default Panel.mount(() => Effect.void)
  `,
  )
  expect(await projectReport("inspect", entry, "Panel")).toMatchObject({
    mount: true,
    implementation: "panel.ts",
    host: "popup",
  })
  const report = await verify(entry, { target: "chrome", plan: true, base: undefined })
  expect(report).toMatchObject({
    status: "planned",
    evidence: [],
    required: [{ id: "Panel", required: "popup.open" }],
    plan: { coverage: { unverifiedEntries: ["Capture", "Reader"] } },
  })
})

test("inspection rejects untracked worker files and links invalid exports to their own APIs", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "entries-"))
  const entry = project(temp.path)
  const worker = join(temp.path, "worker.ts")
  const resources = join(temp.path, "resources.ts")
  renameSync(worker, join(temp.path, ".hidden.ts"))
  writeFileSync(resources, readFileSync(resources, "utf8").replace("./worker.ts", "./.hidden.ts"))
  expect(await projectReport("inspect", entry)).toMatchObject({
    ok: false,
    code: "LAPEL_UNTRACKED_INPUT",
  })
  for (const [file, code, symbol] of [
    ["reader.ts", "LAPEL_CONTENT_CONTRACT", "Chrome.ContentScript"],
    [".hidden.ts", "LAPEL_WORKER_CONTRACT", "Chrome.Worker"],
  ] as const) {
    const path = join(temp.path, file)
    const original = readFileSync(path)
    writeFileSync(path, 'export default "PRIVATE"')
    const result = await projectReport("inspect", entry)
    expect(result).toMatchObject({
      ok: false,
      code,
      source: file,
      next: `bun lapel api ${symbol} --json`,
    })
    expect(JSON.stringify(result)).not.toContain("PRIVATE")
    expect(JSON.stringify(result)).not.toContain(temp.path)
    writeFileSync(path, original)
  }
})

test("host permissions cannot hide browser entries excluded by TypeScript", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "entries-"))
  const entry = project(temp.path)
  writeFileSync(
    join(temp.path, "tsconfig.json"),
    JSON.stringify({
      files: ["extension.ts"],
      compilerOptions: {
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        module: "Preserve",
        target: "ES2024",
        strict: true,
      },
    }),
  )
  const result = await verify(entry, {
    target: "chrome",
    plan: false,
    base: undefined,
    runner: join(temp.path, "unused"),
  })
  expect(result.checks).toMatchObject({ typecheck: "failed", catalog: "passed", chrome: "not-run" })
  expect(result.diagnostics).toMatchObject([
    { code: "VerifyEntryExcluded", source: "reader.ts", related: ["worker.ts"] },
  ])
})
