import { expect, test } from "bun:test"
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentProject } from "../../../../tests/agent-project.ts"
import { listen } from "../../src/cli/dev/ipc.ts"
import { projectReport } from "../../src/cli/report.ts"
import { snapshot, sourceRevision } from "../../src/cli/revision.ts"

const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
const starter = join(import.meta.dir, "../../src/cli/starter")
function run(cwd: string, args: string[], status = 0) {
  const child = Bun.spawnSync([process.execPath, cli, ...args, "--json"], { cwd })
  const output = child.stdout.toString()
  expect(child.exitCode, output).toBe(status)
  expect(child.stderr.toString()).toBe("")
  expect(output).not.toContain("PRIVATE")
  expect(output).not.toContain(cwd)
  const result = JSON.parse(output)
  expect(result).toMatchObject({ schemaVersion: 1, command: args[0], ok: status === 0 })
  return result
}

test("machine argument and load errors produce one redacted JSON diagnostic", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  expect(run(temp.path, ["test", "--layer", "PRIVATE"], 1)).toMatchObject({ phase: "parse" })
  expect(run(temp.path, ["verify"], 1)).toMatchObject({ phase: "parse" })
  writeFileSync(
    join(temp.path, "extension.ts"),
    'console.log("PRIVATE"); console.error("PRIVATE"); throw Error("PRIVATE")',
  )
  expect(run(temp.path, ["inspect"], 1)).toMatchObject({ phase: "load", source: "extension.ts" })
  expect(readdirSync(temp.path)).toEqual(["extension.ts"])
})

test("reports edits, affected callers and registered tests from the last good check", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  cpSync(starter, temp.path, { recursive: true })
  writeFileSync(
    join(temp.path, "lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { story } from "@lapeljs/core/testing"
    export default [story("mark-page",import.meta.url, Effect.die("PRIVATE"))]
  `,
  )
  const check = (status = 0) => run(temp.path, ["check", "--changed"], status)
  const first = check()
  expect(first).toMatchObject({
    baseline: null,
    session: null,
    stale: false,
    checks: { plan: "passed", tests: "not-run", typecheck: "not-run" },
    permissions: { added: ["activeTab", "scripting"], removed: [] },
  })
  expect(existsSync(join(temp.path, "dist"))).toBe(false)
  expect(check()).toMatchObject({
    baseline: first.revision,
    changed: [],
    affected: { ids: [], tests: [], permissions: [] },
  })
  // Benchmarks never enter a build and select no tests.
  writeFileSync(join(temp.path, "lapel.benchmarks.ts"), 'throw Error("PRIVATE")')
  expect(check()).toMatchObject({
    changed: ["lapel.benchmarks.ts"],
    affected: { ids: [], tests: [], permissions: [] },
  })
  appendFileSync(join(temp.path, "page.ts"), '\nconsole.log("PRIVATE")\n')
  const edited = check()
  expect(edited.changed).toEqual(["page.ts"])
  expect(edited.affected.ids).toContain("Page/Mark")
  expect(edited.affected.ids).toContain("mark-page")
  expect(edited.affected.permissions).toEqual(["activeTab", "scripting"])
  expect(edited.affected.tests).toEqual([
    { id: "mark-page", layer: "story", file: "lapel.tests.ts" },
  ])
})

test("standalone test imports cannot widen a popup edit to unrelated native triggers", () => {
  using project = agentProject()
  const check = () => run(project.path, ["check", "--changed"])
  check()
  appendFileSync(join(project.path, "src/Panel.ts"), "\n// Update the popup\n")
  const edit = check()
  expect(edit.changed).toEqual(["src/Panel.ts"])
  expect(edit.affected.ids).toContain("Panel/CopyPage")
  expect(edit.affected.ids).toContain("Panel/Recopy")
  expect(edit.affected.ids).not.toContain("Page/CopySelection")
  expect(edit.affected.permissions).not.toContain("contextMenus")
  expect(edit.coverage.unverifiedTriggers).toEqual([])
  expect(edit.affected.tests.length).toBeGreaterThan(0)
})

test("an imported private command stays affected when its caller owns another command", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  cpSync(starter, temp.path, { recursive: true })
  const shared = join(temp.path, "shared.ts")
  const imports = `
    import * as Chrome from "@lapeljs/core/chrome"
    import { Page } from "./resources.ts"
  `
  const command = (label: string) => `${imports}
    export const description = "${label}"
    export const named = Chrome.Command("named", { description: "Named" }, Page.Mark)
  `
  writeFileSync(shared, command("First"))
  writeFileSync(
    join(temp.path, "private.ts"),
    `${imports}
    import { description } from "./shared.ts"
    export default Chrome.Command("private", { description }, Page.Mark)
    `,
  )
  writeFileSync(
    join(temp.path, "extension.ts"),
    `${imports}
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import { named } from "./shared.ts"
    import other from "./private.ts"
    export const root = Chrome.Command("root", { description: "Root" }, Page.Mark)
    export default Extension.make("Example", { name: "Example", version: "1.0.0" },
      Effect.all([root, named, other]))
    `,
  )
  const check = () => run(temp.path, ["check", "--changed"])
  check()
  writeFileSync(shared, command("Second"))
  const edit = check()
  expect(edit.changed).toEqual(["shared.ts"])
  expect(edit.coverage.unverifiedTriggers).toContain("private")
  expect(check().affected.ids).toEqual([])
})

test("Bun-resolved aliases link local helpers to callers without pulling in installed packages", () => {
  using project = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  const root = project.path
  const entry = join(root, "extension.ts")
  mkdirSync(join(root, "src"))
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
  )
  writeFileSync(
    entry,
    'import { Effect } from "effect"\nimport { helper } from "@/copy.ts"\nexport default Effect.succeed(helper)',
  )
  writeFileSync(join(root, "src/copy.ts"), "export const helper = 1")
  const report = snapshot(entry)
  expect(report.importers["src/copy.ts"]).toEqual(["extension.ts"])
  expect(Object.keys(report.files)).toEqual(["extension.ts", "src/copy.ts", "tsconfig.json"])
})

test("an edit to another export of a binding module reaches its importers and tests", () => {
  using temp = agentProject()
  const check = () => run(temp.path, ["check", "--changed"])
  const catalog = join(temp.path, "lapel.tests.ts")
  const registrations = (extra: string) => `
    import { Effect } from "effect"
    import { story, play } from "@lapeljs/core/testing"
    const source = import.meta.resolve("./test/Panel.cases.ts")
    export default [
      story("Panel/CopyPage", import.meta.url, Effect.void),
      play("Panel/Recopy", source, Effect.void),
      ${extra}
    ]
  `
  writeFileSync(catalog, registrations(""))
  check()
  const helper = join(temp.path, "src/Copy.ts")
  writeFileSync(helper, readFileSync(helper, "utf8").replace("Couldn’t copy.", "Clipboard failed."))
  const mixed = check()
  expect(mixed.changed).toEqual(["src/Copy.ts"])
  expect(mixed.affected.ids).toContain("Panel/Recopy")
  expect(mixed.affected.ids).toContain("Panel/OpenShortcuts")
  expect(mixed.coverage.missingChrome).toContain("Panel/Recopy")
  expect(mixed.affected.tests.map(({ id }: { id: string }) => id)).toContain("Panel/Recopy")

  // Registration changes can leave the source path and even the case count unchanged.
  writeFileSync(catalog, registrations('play("Panel/OpenShortcuts", source, Effect.void),'))
  const added = check()
  expect(added.changed).toEqual(["lapel.tests.ts"])
  expect(added.affected.tests).toHaveLength(3)
  expect(added.affected.ids).toContain("Panel/OpenShortcuts")
  writeFileSync(
    catalog,
    registrations('play("Panel/OpenShortcuts", source, Effect.die("PRIVATE")),'),
  )
  expect(check().affected.tests).toHaveLength(3)
  expect(check().affected.tests).toEqual([])
})

test("external imports in generic TypeScript and nested styles affect the revision", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  const root = join(temp.path, "app")
  mkdirSync(root)
  const entry = join(root, "extension.ts")
  writeFileSync(
    entry,
    `
    import { label } from "../shared.ts"
    const id = <T>(input: T) => input
    export const name = id(label)
  `,
  )
  writeFileSync(join(temp.path, "shared.ts"), 'export const label = "One"')
  writeFileSync(join(root, "panel.css"), '@import "../styles.css";')
  writeFileSync(join(temp.path, "styles.css"), "@import url(./colors.css);")
  writeFileSync(join(temp.path, "colors.css"), "html { color: navy; }")
  for (const file of ["shared.ts", "styles.css", "colors.css"]) {
    const before = sourceRevision(entry)
    appendFileSync(join(temp.path, file), " ")
    expect(sourceRevision(entry), file).not.toBe(before)
  }
})

test("a new shortcut reports the reused action and its own missing browser proof", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  cpSync(starter, temp.path, { recursive: true })
  const check = () => run(temp.path, ["check", "--changed"])
  const path = join(temp.path, "extension.ts")
  const source = readFileSync(path, "utf8")
  writeFileSync(
    join(temp.path, "lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { play } from "@lapeljs/core/testing"
    export default [play("Page/Mark",import.meta.url,Effect.void)]
  `,
  )
  check()
  const extra = `
    import { Effect } from "effect"
    const again = Browser.Command(
      "mark-again",
      { description: "Another shortcut", shortcut: { default: "Ctrl+Shift+U" } },
      Page.Mark,
    )
  `
  writeFileSync(path, extra + source.replace(", shortcut)", ", Effect.all([shortcut, again]))"))
  const report = check()
  expect(report.resources).toEqual({ added: ["mark-again"], removed: [] })
  expect(report.affected.actions).toEqual(["Page/Mark"])
  expect(report.affected.tests).toEqual([
    { id: "Page/Mark", layer: "play", file: "lapel.tests.ts" },
  ])
  expect(report.coverage.unverifiedTriggers).toContain("mark-again")
  expect(report.coverage.missingChrome).toEqual([])
  expect(report.permissions).toEqual({ added: [], removed: [] })
  expect(check().coverage).toEqual({ unverifiedTriggers: [], missingChrome: [] })

  writeFileSync(path, source)
  const removed = check()
  expect(removed.resources).toEqual({ added: [], removed: ["mark-again"] })
  expect(removed.coverage.unverifiedTriggers).not.toContain("mark-again")
})

test("a Chrome popup fixture cannot certify a native shortcut with the same ID", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  cpSync(starter, temp.path, { recursive: true })
  const catalog = join(temp.path, "lapel.tests.ts")
  writeFileSync(
    catalog,
    `
    import { chrome } from "@lapeljs/core/testing"
    export default [chrome("mark-page", import.meta.url, {
      html: "<p>Page</p>", click: "button", expect: {selector: "pre", text: "Page"}
    })]
  `,
  )
  const registered = run(temp.path, ["check", "--changed"])
  expect(registered.coverage.missingChrome).not.toContain("mark-page")
  expect(registered.coverage.unverifiedTriggers).toContain("mark-page")
})

test("a rejected plan cannot hide later resource or permission removals", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  cpSync(starter, temp.path, { recursive: true })
  const entry = join(temp.path, "extension.ts")
  const check = (status = 0) => run(temp.path, ["check", "--changed"], status)
  const edited = check()
  const empty = `
    import {Extension} from "@lapeljs/core"
    import {Effect} from "effect"
    export default Extension.make("App",{name:"App",version:"1"},Effect.void)
  `
  writeFileSync(entry, empty.replace('version:"1"', 'version:"PRIVATE"'))
  expect(check(1)).toMatchObject({
    phase: "plan",
    code: "LAPEL_VERSION",
    field: "version",
    stale: true,
  })
  writeFileSync(entry, empty)
  const removed = check()
  expect(removed.baseline).toBe(edited.revision)
  expect(removed.permissions.removed).toEqual(["activeTab", "scripting"])
  expect(removed.affected.ids).toContain("Page/Mark")
})

test("an edit during planning does not advance the baseline, including on a cold start", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  cpSync(starter, temp.path, { recursive: true })
  appendFileSync(
    join(temp.path, "extension.ts"),
    `
    import {writeFileSync} from "node:fs"
    writeFileSync(import.meta.dir+"/other.ts","")
  `,
  )
  expect(run(temp.path, ["check", "--changed"], 1)).toMatchObject({
    stale: true,
    code: "LAPEL_SOURCE_CHANGED",
  })
  expect(run(temp.path, ["check", "--changed"]).baseline).toBeNull()
})

test("check does not follow a redirected .lapel directory", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  using other = mkdtempDisposableSync(join(import.meta.dir, "other-"))
  cpSync(starter, temp.path, { recursive: true })
  symlinkSync(other.path, join(temp.path, ".lapel"))
  expect(run(temp.path, ["check"], 1)).toMatchObject({ code: "LAPEL_WORKDIR" })
  expect(readdirSync(other.path)).toEqual([])
})

test("snapshot covers all public files, outside entry/style paths and their static imports", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  const root = join(temp.path, "app")
  mkdirSync(root)
  const entry = join(root, "extension.ts")
  writeFileSync(
    entry,
    `
    const unrelated = "../private.ts"
    const page = {entry: "../page.ts"}
    const panel = {entry: new URL("../panel.ts",import.meta.url).href, styles:["../popup.css"]}
  `,
  )
  writeFileSync(join(temp.path, "private.ts"), "")
  writeFileSync(join(temp.path, "page.ts"), 'import "./child.ts"')
  writeFileSync(join(temp.path, "panel.ts"), "")
  writeFileSync(join(temp.path, "child.ts"), "")
  writeFileSync(join(temp.path, "popup.css"), "")
  const files = [
    "public/dist/item",
    "public/coverage/foo",
    "public/node_modules/logo",
    "public/assets.zip",
    "public/dist-123456789012.zip",
  ]
  for (const file of files) {
    mkdirSync(join(root, file, ".."), { recursive: true })
    writeFileSync(join(root, file), "")
  }
  const expected = [
    "../child.ts",
    "../page.ts",
    "../panel.ts",
    "../popup.css",
    "extension.ts",
    ...files,
  ]
  expect(Object.keys(snapshot(entry).files)).toEqual(expected.sort())
  for (const file of expected) {
    const before = sourceRevision(entry)
    appendFileSync(join(root, file), " ")
    expect(sourceRevision(entry), file).not.toBe(before)
  }
  const before = sourceRevision(entry)
  for (const name of ["dist", "dist-firefox", "dist-safari", "node_modules", ".lapel"]) {
    mkdirSync(join(root, name))
    writeFileSync(join(root, name, "generated.ts"), "")
  }
  writeFileSync(join(root, "dist-123456789012.zip"), "")
  expect(sourceRevision(entry)).toBe(before)
})

test("a stale attached browser cannot advance the successful check baseline", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  cpSync(starter, temp.path, { recursive: true })
  const entry = join(temp.path, "extension.ts")
  const revision = sourceRevision(entry)
  let loaded = "a".repeat(64)
  const close = await listen(entry, async () => ({
    source: revision,
    built: revision,
    loaded,
    extensionId: "a".repeat(32),
    contexts: [],
    artifactSha256: "b".repeat(64),
    stale: loaded !== revision,
  }))
  try {
    expect(await projectReport("check", entry, "changed")).toMatchObject({
      ok: false,
      code: "LAPEL_STALE",
      stale: true,
      session: { loaded },
      baseline: null,
    })
    loaded = revision
    expect(await projectReport("check", entry, "changed")).toMatchObject({
      ok: true,
      stale: false,
      session: { loaded },
      baseline: null,
    })
  } finally {
    close()
  }
})

test("external extension reports are independent of the CLI working directory", () => {
  using project = mkdtempDisposableSync(join(tmpdir(), "lapel-external-"))
  cpSync(starter, project.path, { recursive: true })
  symlinkSync(
    join(import.meta.dir, "../../../../node_modules"),
    join(project.path, "node_modules"),
    "dir",
  )
  const local = run(project.path, ["inspect"])
  const other = run(import.meta.dir, ["inspect", join(project.path, "extension.ts")])
  expect(other).toEqual(local)
  expect(JSON.stringify(other)).not.toContain("file:///")
  expect(local.nodes).toContainEqual(
    expect.objectContaining({ id: "Page/Mark", implementation: "page.ts" }),
  )
})

test("an unreachable test registration cannot satisfy check or run a side effect", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "check-"))
  cpSync(starter, temp.path, { recursive: true })
  writeFileSync(
    join(temp.path, "lapel.tests.ts"),
    `
    import {Effect} from "effect"
    import {story} from "@lapeljs/core/testing"
    import {writeFileSync} from "node:fs"
    export default [story("Bogus",import.meta.url,Effect.sync(()=>writeFileSync(import.meta.dir+"/ran","")))]
  `,
  )
  for (const args of [["check"], ["test", "--id", "Bogus", "--layer", "story"]]) {
    expect(run(temp.path, args, 1)).toMatchObject({
      code: "LAPEL_TEST_RESOURCE",
      phase: "test",
      resource: "Bogus",
    })
    expect(existsSync(join(temp.path, "ran"))).toBe(false)
  }
})

test("target checks use separate baselines, permissions, catalogs and dev sessions", async () => {
  using project = mkdtempDisposableSync(join(import.meta.dir, "targets-"))
  cpSync(starter, project.path, { recursive: true })
  const entry = join(project.path, "extension.ts")
  writeFileSync(
    entry,
    `
    import { Extension } from "@lapeljs/core"
    import * as Browser from "@lapeljs/core/browser"
    import * as Chrome from "@lapeljs/core/chrome"
    import * as Firefox from "@lapeljs/core/firefox"
    import { Page } from "./resources.ts"
    const menu = Browser.ContextMenu("mark-page", {title: "Mark", contexts: ["page"]}, Page.Mark)
    export default Extension.make("Sample", {name:"Sample",version:"1",targets:[
      Chrome.Target(), Firefox.Target({id:"sample@example.org"})
    ]}, menu)
  `,
  )
  writeFileSync(
    join(project.path, "lapel.tests.ts"),
    `
    import { chrome } from "@lapeljs/core/testing"
    export default [chrome("mark-page", import.meta.url, {
      html: "<p>Page</p>", click: "button", expect: {selector: "pre", text: "Page"}
    })]
  `,
  )
  const check = (target: string) => run(project.path, ["check", "--target", target, "--changed"])
  const chrome = check("chrome")
  expect(chrome).toMatchObject({
    target: "chrome",
    baseline: null,
    permissions: { added: ["activeTab", "contextMenus", "scripting"] },
    affected: { tests: [{ id: "mark-page", layer: "chrome", file: "lapel.tests.ts" }] },
  })
  let calls = 0
  const close = await listen(entry, async () => {
    calls++
    return null
  })
  try {
    const firefox = await projectReport("check", entry, "changed", "firefox")
    expect(firefox).toMatchObject({
      target: "firefox",
      baseline: null,
      session: null,
      permissions: { added: ["activeTab", "menus", "scripting"] },
      affected: { tests: [] },
      coverage: { unverifiedTriggers: ["mark-page"] },
    })
    expect(calls).toBe(0)
  } finally {
    close()
  }
  for (const target of ["chrome", "firefox"]) {
    expect(check(target)).toMatchObject({
      target,
      baseline: chrome.revision,
      changed: [],
      permissions: { added: [], removed: [] },
    })
  }
})

test("target selectors follow omitted resources and count only applicable cases in a group", () => {
  using project = mkdtempDisposableSync(join(import.meta.dir, "targets-"))
  cpSync(starter, project.path, { recursive: true })
  writeFileSync(
    join(project.path, "extension.ts"),
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import * as Browser from "@lapeljs/core/browser"
    import * as Chrome from "@lapeljs/core/chrome"
    import * as Firefox from "@lapeljs/core/firefox"
    import { Page } from "./resources.ts"
    const command = (id) => Browser.Command(id, { description: id }, Page.Mark)
    export default Extension.make("Sample", { name: "Sample", version: "1",
      targets: [Chrome.Target(), Firefox.Target({id: "sample@example.org"})]
    }, Effect.all([
      Browser.whenSupported(Browser.Capability.serviceWorker, command("chrome-only")),
      Browser.whenSupported(Browser.Capability.eventPage, command("firefox-only")),
    ]))
  `,
  )
  const file = join(project.path, "lapel.tests.ts")
  const source = `
    import { Effect } from "effect"
    import * as Test from "@lapeljs/core/testing"
    const story = (id, run = Effect.void) => Test.story(id, import.meta.url, run)
    export default [
      Test.forTargets(["chrome"], story("chrome-only")),
      Test.forTargets(["firefox"], story("firefox-only")),
      story("Page/Mark"),
      Test.forTargets(["firefox"], story("Page/Mark", Effect.die("wrong target"))),
      Test.forTargets(["chrome"], story("Page/Mark")),
    ]
  `
  writeFileSync(file, source)
  for (const target of ["chrome", "firefox"]) {
    const report = run(project.path, ["check", "--target", target])
    expect(report.affected.tests).toEqual([
      { id: `${target}-only`, file: "lapel.tests.ts", layer: "story", targets: [target] },
      { id: "Page/Mark", file: "lapel.tests.ts", layer: "story" },
      { id: "Page/Mark", file: "lapel.tests.ts", layer: "story", targets: [target] },
    ])
  }
  expect(run(project.path, ["test", "--id", "Page/Mark", "--layer", "story"])).toMatchObject({
    ok: true,
    attempted: 2,
    passed: 2,
    failed: 0,
  })
  writeFileSync(file, source.replace('story("firefox-only")', 'story("missing")'))
  expect(run(project.path, ["check", "--target", "firefox"], 1)).toMatchObject({
    code: "LAPEL_TEST_RESOURCE",
    resource: "missing",
    target: "firefox",
    next: expect.stringContaining("inspect --target firefox --json"),
  })
})
