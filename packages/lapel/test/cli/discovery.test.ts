import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { version as effectVersion } from "effect/package.json" with { type: "json" }
import { exports as entrypoints, version } from "../../package.json" with { type: "json" }
import { api, inspect, nodes } from "../../src/cli/discovery.ts"
import { Diagnostic } from "../../src/cli/protocol.ts"
import type { Plan } from "../../src/plan.ts"

const cli = resolve(import.meta.dir, "../../src/cli/lapel.ts")
const entry = resolve(import.meta.dir, "../../src/cli/starter/extension.ts")

function run(args: string[], status = 0) {
  const child = Bun.spawnSync([process.execPath, cli, ...args, "--json"])
  expect(child.exitCode, child.stderr.toString()).toBe(status)
  return JSON.parse(child.stdout.toString())
}

test("api reports the installed versions, examples and public test tools", () => {
  const catalog = api()
  if (!("symbols" in catalog)) throw new Error("Missing catalog")
  const names = catalog.symbols.map((row) => row.symbol)
  expect(names).toEqual([...new Set(names)].sort())
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  for (const row of catalog.symbols) {
    expect(row.example).toContain(row.symbol)
    expect(transpiler.transformSync(`export const example = (${row.example})`)).toBeTruthy()
    for (const tool of row.testTools) expect(names).toContain(tool)
    expect(api(row.symbol)).toMatchObject(row)
  }
  expect(run(["api", "Chrome.ContentScript"])).toMatchObject({
    ok: true,
    schemaVersion: 1,
    version,
    effectVersion,
    module: "lapel/chrome",
    hosts: ["content"],
    permissions: ["activeTab", "scripting"],
    testTools: ["ChromeTest.action", "Test.chrome"],
  })
  expect(api("Chrome.closePopup")).toMatchObject({ hosts: ["popup"], permissions: [] })
  expect(run(["api", "not-a-symbol"], 1)).toMatchObject({ code: "UnknownSymbol", expected: names })
})

// TODO integration: run unconditionally when the popup milestone lands.
test.if("./chrome/testing" in entrypoints)(
  "api symbols resolve against public module exports",
  async () => {
    const catalog = api()
    if (!("symbols" in catalog)) throw new Error("Missing catalog")
    for (const row of catalog.symbols) {
      const path = row.symbol.split(".")
      if (row.module !== "lapel") path.shift()
      let member = await import(row.module)
      for (const key of path) {
        expect(Object.hasOwn(member, key), row.symbol).toBe(true)
        member = member[key]
      }
      expect(member).toBeDefined()
    }
  },
)

test.if("./chrome/testing" in entrypoints)(
  "Markdown It reports the real popup command, action schemas and incoming menu costs",
  () => {
    const path = resolve(import.meta.dir, "../../../../examples/markdown-it/extension.ts")
    const panel = run(["inspect", path, "--id", "Panel/CopyPage"])
    expect(panel).toMatchObject({
      host: "popup",
      definition: "src/PanelCommands.ts",
      implementation: "src/Panel.ts",
    })
    expect(panel.uses).toContainEqual(
      expect.objectContaining({
        id: "Page/ReadPage",
        host: "content",
        transport: "document-rpc",
        definition: "src/Resources.ts",
        implementation: "src/Page.ts",
        success: "Clip",
        error: "ConversionError",
        permissions: ["activeTab", "scripting"],
      }),
    )
    expect(panel.uses).toContainEqual(
      expect.objectContaining({
        id: "Binding/CopyAndSave",
        definition: "src/Copy.ts",
        transport: "local",
        uses: ["Clipboard/write", "Storage/lastClip/write"],
        permissions: ["clipboardWrite", "storage"],
      }),
    )
    const selection = run(["inspect", path, "--id", "Page/CopySelection"])
    expect(selection.permissions).toEqual(["clipboardWrite", "storage"])
    expect(selection.callers).toContainEqual(
      expect.objectContaining({
        from: "copy-selection-as-markdown",
        host: "worker",
        permissions: ["activeTab", "contextMenus", "scripting"],
      }),
    )
    expect(JSON.stringify(selection.dependencies)).not.toContain("StartPicker.uses")
    expect(JSON.stringify(selection.dependencies)).toContain("CopySelection.uses.publish.uses.copy")
  },
  20000,
)

test("a planned shortcut reaches the content action with relative paths and its injection costs", () => {
  const selected = run(["inspect", entry, "--id", "mark-page"])
  expect(selected).toMatchObject({
    id: "mark-page",
    host: "worker",
    permissions: ["activeTab", "scripting"],
    tests: [],
    missingLayers: ["story", "scene", "play", "chrome"],
  })
  expect(selected.uses[0]).toMatchObject({
    id: "Page/Mark",
    host: "content",
    implementation: "page.ts",
    transport: "document-rpc",
    permissions: ["activeTab", "scripting"],
    consumers: ["mark-page"],
  })
  expect(JSON.stringify(selected)).not.toContain(import.meta.dir)
  const invalid = run(["inspect", entry, "--id", "secret-that-must-not-be-reflected"], 1)
  expect(invalid).toMatchObject({ code: "UnknownResource", phase: "inspect" })
  expect(invalid.expected).toContain("Page/Mark")
  expect(JSON.stringify(invalid)).not.toContain("secret-that-must-not-be-reflected")
}, 20000)

const popup = {
  id: "Panel",
  entry: pathToFileURL(resolve(import.meta.dir, "Panel.ts")).href,
  styles: [pathToFileURL(resolve(import.meta.dir, "dark theme.css")).href],
  title: "Sample",
  exportName: "default",
  bindings: [],
}
const bindings = [
  { from: "Panel", operation: "command", to: "Panel/Copy" },
  {
    from: "Panel/Copy",
    operation: "use",
    to: "Binding/Shared",
    host: "popup",
    field: "Panel/Copy.uses.read",
  },
  { from: "Page/Copy", operation: "use", to: "Binding/Shared", host: "content" },
  { from: "Binding/Shared", operation: "local", to: "Page/Read", host: "content" },
  { from: "Binding/Shared", operation: "document-rpc", to: "Page/Read", host: "popup" },
  { from: "Binding/Shared", operation: "use", to: "Clipboard/write", host: "popup" },
  { from: "Binding/Shared", operation: "use", to: "Clipboard/write", host: "content" },
] as const

const graph: Plan = {
  popup,
  bindings,
  scripts: [],
  menus: [],
  commands: [],
  manifest: { manifest_version: 3, name: "Sample", version: "1" },
  resources: [
    { id: "Sample/Panel", type: "Chrome.Popup" },
    { id: "Sample/Panel/Copy", type: "Chrome.PopupCommand" },
    { id: "Sample/Page/Copy", type: "Action" },
    { id: "Sample/Page/Read", type: "Action" },
  ],
  permissions: {
    activeTab: ["Binding/Shared → document-rpc → Page/Read"],
    clipboardWrite: ["Binding/Shared → use → Clipboard/write"],
    scripting: ["Binding/Shared → document-rpc → Page/Read"],
  },
}
const tests = [
  { id: "Panel/Copy", layer: "play", file: "test/Panel.ts" },
  { id: "Page/Copy", layer: "chrome", file: "test/Other.ts" },
]

test("inspect follows the shared binding in its caller's host and reports only registered tests", () => {
  const panel = inspect(graph, import.meta.path, tests, "Panel/Copy")
  if (!("dependencies" in panel)) throw new Error("Missing dependencies")
  expect(panel.tests).toEqual(tests.slice(0, 1))
  expect(panel.missingLayers).toEqual(["story", "scene", "chrome"])
  expect(panel.consumers).toEqual(["Panel"])
  expect(panel.permissions).toEqual(["activeTab", "clipboardWrite", "scripting"])
  expect(panel.uses[0]).toMatchObject({
    id: "Binding/Shared",
    host: "popup",
    transport: "local",
    field: "Panel/Copy.uses.read",
    uses: ["Clipboard/write", "Page/Read"],
  })
  expect(panel.dependencies[0]?.uses[0]).toMatchObject({
    id: "Page/Read",
    host: "content",
    transport: "document-rpc",
  })
  const page = inspect(graph, import.meta.path, tests, "Page/Copy")
  if (!("dependencies" in page)) throw new Error("Missing dependencies")
  expect(page.permissions).toEqual(["clipboardWrite"])
  expect(page.dependencies[0]?.uses[0]).toMatchObject({ id: "Page/Read", transport: "local" })
  expect(inspect(graph, import.meta.path, tests, "Clipboard/write")).toMatchObject({
    permissions: ["clipboardWrite"],
    consumers: ["Binding/Shared"],
  })
  expect(() => inspect(graph, import.meta.path, tests, "missing")).toThrow(Diagnostic)
})

test("the full graph retains plan fields, localizes paths and agrees with check", () => {
  const full = inspect(graph, import.meta.path, tests)
  if (!("nodes" in full)) throw new Error("Missing graph")
  expect(full.popup).toMatchObject({ entry: "Panel.ts", styles: ["dark theme.css"] })
  expect(full.bindings).toEqual(graph.bindings)
  expect(full.nodes).toEqual(nodes(graph, import.meta.path))
  expect(JSON.stringify(full)).not.toContain("file:")
  expect(graph.popup?.entry).toStartWith("file:")
})
