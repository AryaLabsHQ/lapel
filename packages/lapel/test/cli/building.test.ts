import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { digest } from "../../src/cli/revision.ts"
import { extract } from "../../src/cli/verify.ts"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

function run(cwd: string, args: string[], status = 0) {
  const result = Bun.spawnSync([process.execPath, cli, ...args], { cwd })
  expect(result.exitCode, result.stderr.toString()).toBe(status)
  return (status && !args.includes("--json") ? result.stderr : result.stdout).toString()
}

const json = (cwd: string, args: string[], status = 0) => {
  const output = run(cwd, [...args, "--json"], status)
  expect(output.trimEnd().split("\n")).toHaveLength(1)
  return JSON.parse(output)
}

const temporary = () => mkdtempDisposableSync(join(root, ".lapel-project-"))

/** A popup, a viewer on every page and a permission kept since the first release. */
function project(
  path: string,
  { keeper = "permissions" as "permissions" | "worker", version = "1.2.0" } = {},
) {
  const file = (name: string, code: string) => writeFileSync(join(path, name), code)
  const reason = `{ activeTab: "Granted since the first release" }`
  file(
    "extension.ts",
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import { Access, Panel, Viewer } from "./resources.ts"
    export default Extension.make("Lens", { name: "Lens", version: "${version}" },
      Effect.all([Access, Viewer, Panel]))
  `,
  )
  file(
    "resources.ts",
    `
    import * as Browser from "@lapeljs/core/browser"
    import * as Chrome from "@lapeljs/core/chrome"
    export const Panel = Browser.Popup("Panel", { entry: "./popup.ts", title: "Lens" })
    export const Viewer = Chrome.ContentScript("Viewer", {
      entry: "./viewer.ts", injection: "automatic", world: "isolated",
      matches: ["<all_urls>"], broadAccess: "Any page can be a JSON response", runAt: "document_idle",
    })
    export const Access = ${
      keeper === "worker"
        ? `Chrome.Worker("Access", { entry: "./worker.ts", permissions: ${reason} })`
        : `Chrome.Permissions("Access", { permissions: ${reason} })`
    }
  `,
  )
  file(
    "popup.ts",
    `
    import { Schema } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { Panel } from "./resources.ts"
    const message = UiSchema.TaggedEnum({ Ready: {} })
    const component = Html.component({ name: "Panel", model: Schema.Struct({}), message }).make({
      init: ($) => $.set({}),
      update: ($) => $.model,
      view: (h) => h.p("Lens"),
    })
    export default Panel.implement({ component, commands: Panel.commands(message) })
  `,
  )
  file(
    "viewer.ts",
    `
    import { Effect } from "effect"
    import { Viewer } from "./resources.ts"
    export default Viewer.implement(Effect.void)
  `,
  )
  file(
    "worker.ts",
    `
    import { Effect } from "effect"
    import { Access } from "./resources.ts"
    export default Access.implement(Effect.void)
  `,
  )
}

test("Chrome.Permissions keeps the permissions of an empty worker without the worker", () => {
  using first = temporary()
  using second = temporary()
  project(first.path, { keeper: "worker" })
  project(second.path)
  const worker = json(first.path, ["inspect"])
  const kept = json(second.path, ["inspect"])
  expect(kept.manifest.permissions).toEqual(worker.manifest.permissions)
  expect(kept.permissions).toEqual(worker.permissions)
  expect(worker.manifest.background).toBeDefined()
  expect(kept.manifest.background).toBeUndefined()
  expect(kept.manifest.content_scripts).toEqual(worker.manifest.content_scripts)
  expect(kept.nodes.find((node: { id: string }) => node.id === "Access")).toMatchObject({
    type: "Chrome.Permissions",
    permissions: ["activeTab"],
    permissionReasons: { activeTab: "Granted since the first release" },
  })
  expect(run(second.path, ["inspect"])).toContain(
    "activeTab  Access: Granted since the first release",
  )
  run(second.path, ["build"])
  expect(existsSync(join(second.path, "dist/worker.js"))).toBe(false)
})

test("check reports a permission change with the declaring resource", () => {
  using temp = temporary()
  project(temp.path)
  json(temp.path, ["check", "--changed"])
  const resources = join(temp.path, "resources.ts")
  writeFileSync(
    resources,
    readFileSync(resources, "utf8").replace("{ activeTab:", '{ debugger: "Requests", activeTab:'),
  )
  const changed = json(temp.path, ["check", "--changed"])
  expect(changed.permissions).toEqual({ added: ["debugger"], removed: [] })
  expect(changed.affected.ids).toContain("Access")
  expect(changed.affected.permissions).toContain("debugger")
})

test("ZIP names carry the manifest version and still refuse other content", async () => {
  using temp = temporary()
  project(temp.path)
  const first = json(temp.path, ["zip"])
  const sha256 = digest(readFileSync(first.path))
  expect(first.path).toBe(`${join(temp.path, "dist")}-1.2.0-${sha256.slice(0, 12)}.zip`)
  expect(json(temp.path, ["zip"]).path).toBe(first.path)
  writeFileSync(first.path, "edited")
  expect(json(temp.path, ["zip"], 1)).toMatchObject({ ok: false, command: "zip" })
  expect(readFileSync(first.path, "utf8")).toBe("edited")

  project(temp.path, { version: "1.3.0" })
  expect(json(temp.path, ["zip"]).path).toContain("dist-1.3.0-")

  const scratch = join(temp.path, "scratch")
  mkdirSync(scratch)
  const outdir = join(scratch, "bundle")
  const zipped = json(temp.path, ["zip", "--outdir", outdir])
  expect(await extract(scratch, outdir, join(temp.path, "unpacked"))).toMatchObject({
    sha256: zipped.sha256,
  })
  renameSync(zipped.path, `${outdir}-${zipped.sha256.slice(0, 12)}.zip`)
  await expect(extract(scratch, outdir, join(temp.path, "again"))).rejects.toThrow(
    "Unexpected package",
  )
})

test("size lists every script without touching the project's output", () => {
  using temp = temporary()
  project(temp.path, { keeper: "worker" })
  const before = readdirSync(temp.path).sort()
  const report = json(temp.path, ["size"])
  expect(report).toMatchObject({ ok: true, command: "size", target: "chrome", name: "Lens" })
  expect(report.files.map(({ file }: { file: string }) => file)).toEqual([
    "content/Viewer.js",
    "popup.js",
    "worker.js",
  ])
  const [, popup] = report.files
  expect(popup.gzip).toBeGreaterThan(0)
  expect(popup.gzip).toBeLessThan(popup.bytes)
  const names = popup.inputs.map(({ name }: { name: string }) => name)
  expect(names).toContain("effect")
  expect(names).toContain("@lapeljs/core")
  const sizes = popup.inputs.map(({ bytes }: { bytes: number }) => bytes)
  expect(sizes).toEqual([...sizes].sort((a, b) => b - a))
  expect(JSON.stringify(report)).not.toContain(temp.path)
  expect(JSON.stringify(report)).not.toContain(root)
  expect(json(temp.path, ["size"])).toEqual(report)
  expect(readdirSync(temp.path).sort()).toEqual(before)

  const text = run(temp.path, ["size"])
  expect(text).toMatch(/^popup\.js +[\d.]+ kB +[\d.]+ kB gzip$/m)
  expect(text).toMatch(/^ {2}effect +[\d.]+ kB$/m)
})

test("size --json fails with the planner's code and no project text", () => {
  using temp = temporary()
  project(temp.path)
  expect(json(temp.path, ["size", "--target", "firefox"], 1)).toMatchObject({
    ok: false,
    command: "size",
    code: "LAPEL_TARGET_UNDECLARED",
  })
  writeFileSync(join(temp.path, "popup.ts"), 'import "./missing-PRIVATE.ts"')
  const failed = json(temp.path, ["size"], 1)
  expect(failed).toMatchObject({ ok: false, command: "size" })
  expect(JSON.stringify(failed)).not.toContain("PRIVATE")
  expect(json(temp.path, ["size", "--nope"], 1)).toMatchObject({
    ok: false,
    command: "size",
    code: "LAPEL_ARGUMENTS",
  })
})

/** Toolbar popup and new tab of the same shape, with an optional worker query on the new tab. */
function pages(path: string, { query = false } = {}) {
  const file = (name: string, code: string) => writeFileSync(join(path, name), code)
  file(
    "extension.ts",
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import { Panel } from "./panel.ts"
    import { Tab, Back } from "./tab.ts"
    export default Extension.make("Lens", { name: "Lens", version: "1" }, Effect.all([Panel, Tab, Back]))
  `,
  )
  file(
    "panel.ts",
    `
    import * as Browser from "@lapeljs/core/browser"
    export const Panel = Browser.Popup("Panel", { entry: "./popup-page.ts", title: "Lens" })
  `,
  )
  file(
    "tab.ts",
    `
    import { Action } from "@lapeljs/core"
    import * as Chrome from "@lapeljs/core/chrome"
    import { Schema } from "effect"
    export const Tab = Chrome.NewTab("Tab", { entry: "./tab-page.ts", title: "Lens" })
    export const Back = Chrome.Worker("Back", {
      entry: "./back.ts",
      actions: { Get: Action.make({ success: Schema.String, from: [Tab] }) },
    })
    ${query ? 'export const Status = Tab.query("Status", Back.Get)' : ""}
  `,
  )
  const page = (name: string, from: string) => `
    import { Schema } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { ${name} } from "./${from}"
    ${query && name === "Tab" ? 'import { Status } from "./tab.ts"' : ""}
    const message = UiSchema.TaggedEnum({ Ready: {} })
    const component = Html.component({ name: "${name}", model: Schema.Struct({}), message }).make({
      init: ($) => $.set({}),
      update: ($) => $.model,
      view: (h) => h.p("Lens"),
    })
    const commands = ${name}.commands(message${
      query && name === "Tab" ? ", {}, { onDefect: () => message.Ready(), queries: [Status] }" : ""
    })
    export default ${name}.implement({ component, commands })
  `
  file("popup-page.ts", page("Panel", "panel.ts"))
  file("tab-page.ts", page("Tab", "tab.ts"))
  file(
    "back.ts",
    `
    import { Effect } from "effect"
    import { Back } from "./tab.ts"
    export default Back.implement({
      actions: { Get: { uses: {}, run: () => Effect.succeed("ready") } },
    })
  `,
  )
}

test("a new tab bundles the query runtime only when something declares a query", () => {
  using temp = temporary()
  const sizes = () => {
    const { files } = json(temp.path, ["size"])
    const bytes = (name: string): number =>
      files.find(({ file }: { file: string }) => file === name).bytes
    return { popup: bytes("popup.js"), tab: bytes("newtab.js") }
  }
  pages(temp.path)
  const without = sizes()
  // Importing from the Chrome module costs a little more than the portable popup. The runtime
  // this guards against is over 60 kB.
  expect(without.tab - without.popup).toBeLessThan(40_000)
  pages(temp.path, { query: true })
  expect(sizes().tab - without.tab).toBeGreaterThan(40_000)
})
