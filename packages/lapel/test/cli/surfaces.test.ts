import { expect, test } from "bun:test"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { loadInspection, saveBaseline, selectChanges } from "../../src/cli/change-select.ts"
import { projectReport } from "../../src/cli/report.ts"
import { digest, snapshot, sourceRevision } from "../../src/cli/revision.ts"
import { verify } from "../../src/cli/verify.ts"
import { workdir } from "../../src/cli/cache.ts"

const cli = resolve(import.meta.dir, "../../src/cli/lapel.ts")
const site = "https://example.test/*"
const temporary = () => mkdtempDisposableSync(join(import.meta.dir, "surfaces-"))

function project(path: string) {
  const file = (name: string, code: string) => writeFileSync(join(path, name), code)
  file(
    "extension.ts",
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import { NewTab, Probe, Reader, mark } from "./resources.ts"
    console.log("PRIVATE")
    export default Extension.make("Notes", { name: "Notes", version: "1.2" },
      Effect.all([NewTab, Reader, Probe, mark]))
  `,
  )
  file(
    "resources.ts",
    `
    import { Action } from "@lapeljs/core"
    import * as Browser from "@lapeljs/core/browser"
    import * as Chrome from "@lapeljs/core/chrome"
    import { Schema } from "effect"
    export const Theme = Browser.Storage("theme", { area: "sync", version: 1, schema: Schema.String })
    export const Seen = Browser.Storage.collection("Seen", {
      area: "local", prefix: "seen:", schema: Schema.Boolean,
    })
    export const NewTab = Chrome.NewTab("NewTab", {
      title: "New Tab", entry: "./new-tab.ts", styles: ["./new-tab.css"],
    })
    export const Reader = Chrome.ContentScript("Reader", {
      entry: "./reader.ts", injection: "automatic", world: "isolated",
      matches: ["${site}"], runAt: "document_idle",
    })
    export const Probe = Chrome.ContentScript("Probe", {
      entry: "./probe.ts", injection: "automatic", world: "main",
      matches: ["${site}"], runAt: "document_start",
    })
    export const Page = Chrome.ContentScript("Page", {
      entry: "./page.ts", injection: "on-demand", world: "isolated",
      actions: { Mark: Action.make({}) },
    })
    export const mark = Browser.ContextMenu(
      "mark", { title: "Mark", contexts: ["page"], frame: "top" }, Page.Mark,
    )
  `,
  )
  file(
    "new-tab.ts",
    `
    import { Effect, Schema, Stream } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { NewTab, Seen, Theme } from "./resources.ts"
    const Message = UiSchema.TaggedEnum({ Done: {} })
    export const Commands = NewTab.commands(Message, {
      Forget: {
        uses: { entries: Seen.entries, forget: Seen.remove },
        run: ({ forget }) => forget([]).pipe(Effect.ignore, Effect.as(Message.Done())),
      },
    }, {
      onDefect: () => Message.Done(),
      subscriptions: {
        Follow: {
          uses: { changes: Theme.changes },
          stream: ({ changes }) => changes.pipe(Stream.map(() => Message.Done())),
        },
      },
    })
    const Page = Html.component({ name: "NewTab", model: Schema.Struct({}), message: Message }).make({
      init: ($) => $.set({}).run(Commands.Forget.make()),
      update: { Done: ($) => $.model },
      view: (h) => h.p("Notes"),
      subscriptions: () => [Commands.Follow],
    })
    export default NewTab.implement({ component: Page, commands: Commands })
  `,
  )
  file("new-tab.css", "html { color: navy; }")
  for (const [name, id] of [
    ["reader.ts", "Reader"],
    ["probe.ts", "Probe"],
  ] as const)
    file(
      name,
      `
      import { Effect } from "effect"
      import { ${id} } from "./resources.ts"
      export default ${id}.implement(Effect.void)
    `,
    )
  file(
    "page.ts",
    `
    import { Effect } from "effect"
    import { Page } from "./resources.ts"
    export default Page.implement({ Mark: { uses: {}, run: () => Effect.void } })
  `,
  )
  return join(path, "extension.ts")
}

function run(cwd: string, args: string[], status = 0) {
  const child = Bun.spawnSync([process.execPath, cli, ...args], { cwd })
  const output = child.stdout.toString()
  expect(child.exitCode, output + child.stderr.toString()).toBe(status)
  return output
}

test("inspect reports the new tab, main world, broad access and top-frame menu", () => {
  using temp = temporary()
  const entry = project(temp.path)
  const graph = JSON.parse(run(temp.path, ["inspect", "--json"]))
  expect(graph).toMatchObject({
    ok: true,
    newTab: {
      entry: "new-tab.ts",
      styles: ["new-tab.css"],
      commands: [{ id: "NewTab/Follow" }, { id: "NewTab/Forget" }],
    },
    menus: [{ name: "mark", frame: "top" }],
  })
  const node = (id: string) => graph.nodes.find((item: { id: string }) => item.id === id)
  expect(node("NewTab")).toMatchObject({
    type: "Chrome.NewTab",
    host: "newtab",
    definition: "resources.ts",
    implementation: "new-tab.ts",
  })
  expect(node("NewTab/Forget")).toMatchObject({
    type: "Chrome.NewTabCommand",
    host: "newtab",
    definition: "new-tab.ts",
    implementation: "new-tab.ts",
  })
  expect(node("Probe").automatic).toEqual({
    matches: [site],
    runAt: "document_start",
    world: "main",
  })
  expect(node("mark").frame).toBe("top")
  expect(node("StorageCollection/Seen/remove")).toMatchObject({
    definition: "resources.ts",
    area: "local",
    prefix: "seen:",
  })
  expect(node("SyncStorage/theme/changes").definition).toBe("resources.ts")
  expect(JSON.stringify(graph)).not.toContain("file:")

  writeFileSync(
    join(temp.path, "resources.ts"),
    readFileSync(join(temp.path, "resources.ts"), "utf8").replace(
      `matches: ["${site}"], runAt: "document_idle"`,
      'matches: ["<all_urls>"], broadAccess: "Any page can hold notes", runAt: "document_idle"',
    ),
  )
  expect(JSON.parse(run(temp.path, ["inspect", "--json"])).nodes).toContainEqual(
    expect.objectContaining({
      id: "Reader",
      automatic: {
        matches: ["<all_urls>"],
        runAt: "document_idle",
        broadAccess: "Any page can hold notes",
      },
    }),
  )
  const text = run(temp.path, ["inspect", entry])
  expect(text).toContain("New tab  NewTab  new-tab.ts\n  NewTab/Follow\n  NewTab/Forget\n")
  expect(text).toContain("Reader  document_idle  <all_urls>\n    broad access  Any page can hold")
  expect(text).toContain(`Probe  document_start  ${site}  main world`)
  expect(text).toMatch(/Browser\.ContextMenu {2}\S+\/mark {2}frame top/)
})

test("check reports match changes, new tab commands and unobservable scripts", async () => {
  using temp = temporary()
  const entry = project(temp.path)
  const check = () => projectReport("check", entry, "changed")
  const first = await check()
  // Scenarios cannot cover new tab commands, so they are not reported as gaps.
  expect(first).not.toHaveProperty("coverage.unverifiedCommands")
  expect(first).toMatchObject({
    affected: { ids: expect.arrayContaining(["NewTab/Follow", "NewTab/Forget"]) },
    contentMatches: {
      added: [{ pattern: site, scripts: [{ id: "Probe" }, { id: "Reader" }] }],
      removed: [],
    },
    coverage: {
      unverifiedEntries: ["Reader"],
      missingChrome: [],
      unobservable: { ids: ["Probe"], reason: expect.stringContaining("no trace hooks") },
    },
  })
  expect(await check()).toMatchObject({ contentMatches: { added: [], removed: [] } })
  expect((await check()) as object).not.toHaveProperty("coverage.unobservable")

  appendFileSync(join(temp.path, "probe.ts"), "\n// edited\n")
  expect(await check()).toMatchObject({
    changed: ["probe.ts"],
    affected: { ids: ["Probe"] },
    coverage: { unobservable: { ids: ["Probe"] } },
  })

  const resources = join(temp.path, "resources.ts")
  writeFileSync(
    resources,
    readFileSync(resources, "utf8").replace(
      `matches: ["${site}"], runAt: "document_idle"`,
      'matches: ["<all_urls>"], broadAccess: "Any page can hold notes", runAt: "document_idle"',
    ),
  )
  const widened = JSON.parse(run(temp.path, ["check", "--changed"]))
  expect(widened.contentMatches).toEqual({
    added: [
      {
        pattern: "<all_urls>",
        scripts: [{ id: "Reader", broadAccess: "Any page can hold notes" }],
      },
    ],
    removed: [{ pattern: site, scripts: [{ id: "Reader" }] }],
  })
  expect(widened.permissions).toEqual({ added: [], removed: [] })
})

test("check reads a baseline saved before match and world metadata", async () => {
  using temp = temporary()
  const entry = project(temp.path)
  await projectReport("check", entry, "changed")
  const path = join(workdir(entry, "chrome"), `check-${digest("extension.ts")}.json`)
  const baseline = JSON.parse(readFileSync(path, "utf8"))
  for (const { automatic } of baseline.nodes)
    if (automatic) {
      delete automatic.world
      delete automatic.broadAccess
    }
  writeFileSync(path, JSON.stringify(baseline))
  expect(await projectReport("check", entry, "changed")).toMatchObject({
    baseline: baseline.revision,
    changed: [],
    contentMatches: { added: [], removed: [] },
  })
})

test("verification plans cover new tab entries without demanding main-world proof", async () => {
  using temp = temporary()
  const entry = project(temp.path)
  const inspection = await loadInspection(entry, "chrome")
  saveBaseline(entry, "chrome", inspection)
  const base = { ref: "HEAD", commit: "1".repeat(40), ...snapshot(entry) }
  appendFileSync(join(temp.path, "probe.ts"), "\n// edited\n")
  const plan = selectChanges(entry, "chrome", await loadInspection(entry, "chrome"), base)
  expect(plan.coverage).not.toHaveProperty("unverifiedEntries")

  writeFileSync(
    join(temp.path, "tsconfig.json"),
    JSON.stringify({
      files: ["extension.ts", "reader.ts", "probe.ts", "page.ts"],
      compilerOptions: {
        skipLibCheck: true,
        noCheck: true,
        allowImportingTsExtensions: true,
        module: "Preserve",
        target: "ES2024",
      },
    }),
  )
  const result = await verify(entry, {
    target: "chrome",
    plan: false,
    base: undefined,
    runner: join(temp.path, "unused"),
  })
  expect(result.diagnostics).toMatchObject([{ code: "VerifyEntryExcluded", source: "new-tab.ts" }])
})

test("explain follows new tab commands, subscriptions and collection operations", () => {
  using temp = temporary()
  project(temp.path)
  const explain = (id: string) => JSON.parse(run(temp.path, ["explain", id, "--json"]))
  expect(explain("NewTab/Forget")).toMatchObject({
    type: "Chrome.NewTabCommand",
    definition: { file: "new-tab.ts", name: "Forget" },
    uiHandlers: [{ file: "new-tab.ts" }],
    persistence: [
      { id: "StorageCollection/Seen/entries", definition: "resources.ts" },
      { id: "StorageCollection/Seen/remove", definition: "resources.ts" },
    ],
    unknowns: [],
  })
  expect(explain("NewTab/Follow")).toMatchObject({
    subscription: true,
    definition: { file: "new-tab.ts", name: "Follow" },
    uiHandlers: [{ file: "new-tab.ts" }],
    persistence: [{ id: "SyncStorage/theme/changes", definition: "resources.ts" }],
    unknowns: [],
  })
  expect(run(temp.path, ["explain", "NewTab/Follow"])).toContain("Subscription  new-tab.ts:")
})

test("new tab entries and styles are tracked inputs", async () => {
  using temp = temporary()
  const root = join(temp.path, "app")
  mkdirSync(root)
  const entry = project(root)
  const resources = join(root, "resources.ts")
  writeFileSync(
    resources,
    readFileSync(resources, "utf8").replace('["./new-tab.css"]', '["../shared.css"]'),
  )
  writeFileSync(join(temp.path, "shared.css"), "html { color: navy; }")
  expect(await projectReport("inspect", entry)).toMatchObject({ ok: true })
  for (const path of [join(root, "new-tab.ts"), join(temp.path, "shared.css")]) {
    const before = sourceRevision(entry)
    appendFileSync(path, " ")
    expect(sourceRevision(entry), path).not.toBe(before)
  }
  writeFileSync(
    resources,
    readFileSync(resources, "utf8").replace('["../shared.css"]', '["./.hidden.css"]'),
  )
  writeFileSync(join(root, ".hidden.css"), "")
  expect(await projectReport("inspect", entry)).toMatchObject({
    ok: false,
    code: "LAPEL_UNTRACKED_INPUT",
  })
})

test("build and zip --json print one object and nothing else", () => {
  using temp = temporary()
  project(temp.path)
  const json = (args: string[], status = 0) => {
    const output = run(temp.path, [...args, "--json"], status)
    expect(output.trimEnd().split("\n")).toHaveLength(1)
    expect(output).not.toContain("PRIVATE")
    return JSON.parse(output)
  }
  const outdir = join(temp.path, "dist")
  const built = {
    schemaVersion: 1,
    ok: true,
    target: "chrome",
    name: "Notes",
    version: "1.2",
    outdir,
  }
  expect(json(["build"])).toEqual({ ...built, command: "build" })
  expect(existsSync(join(outdir, "newtab.html"))).toBe(true)
  const zipped = json(["zip"])
  const bytes = readFileSync(zipped.path)
  expect(zipped).toEqual({
    ...built,
    command: "zip",
    path: `${outdir}-1.2-${digest(bytes).slice(0, 12)}.zip`,
    bytes: statSync(zipped.path).size,
    sha256: digest(bytes),
  })
  expect(run(temp.path, ["build"])).toContain(`PRIVATE\nBuilt ${outdir}\n`)

  writeFileSync(zipped.path, "PRIVATE")
  expect(json(["zip"], 1)).toMatchObject({
    command: "zip",
    ok: false,
    code: "LAPEL_BUILD",
    phase: "build",
  })
  expect(json(["build", "--target", "firefox"], 1)).toMatchObject({
    command: "build",
    code: "LAPEL_TARGET_UNDECLARED",
    target: "firefox",
  })
  expect(json(["build", "--target", "PRIVATE"], 1)).toMatchObject({
    command: "build",
    code: "LAPEL_ARGUMENTS",
  })
  writeFileSync(join(temp.path, "new-tab.ts"), 'throw new Error("PRIVATE")')
  expect(json(["build"], 1)).toMatchObject({ ok: false, code: "LAPEL_ENTRY_LOAD", phase: "load" })
})
