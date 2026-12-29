import { expect, test } from "bun:test"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Schema } from "effect"
import { version as effectVersion } from "effect/package.json" with { type: "json" }
import { isExpressionStatement } from "typescript/ast"
import {
  API,
  ModuleKind,
  ScriptTarget,
  SignatureKind,
  SymbolFlags,
  TypeFormatFlags,
} from "typescript/async"
import { version } from "../../package.json" with { type: "json" }
import { Inspection } from "../../src/cli/check.ts"
import signatures from "../../src/cli/discovery/signatures.json" with { type: "json" }
import { api, inspect } from "../../src/cli/discovery.ts"
import { commandJourney, controlObserver } from "../../src/cli/journey.ts"
import { cdp } from "../../src/cli/observations.ts"
import { Diagnostic } from "../../src/cli/protocol.ts"
import type { Plan } from "../../src/plan.ts"
import type { BrowserStep } from "../../src/testing/protocol.ts"
import { type BrowserScenario, runScenario } from "../../src/testing/session.ts"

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
  for (const row of catalog.symbols) {
    expect(row.example).toContain(row.symbol)
    expect(row.commonErrors.length).toBeGreaterThan(0)
    for (const related of [...row.testTools, ...row.related]) expect(names).toContain(related)
    expect(api(row.symbol)).toMatchObject(row)
  }
  expect(run(["api", "Browser.ContentScript"])).toMatchObject({
    ok: true,
    schemaVersion: 1,
    version,
    effectVersion,
    module: "@lapeljs/core/browser",
    hosts: ["content"],
    permissions: ["activeTab", "scripting"],
    testTools: ["BrowserTest.action", "Test.toolbar", "BrowserTest.scenario"],
  })
  const command = run(["api", "Browser.Command"])
  expect(command.testTools).toEqual(["BrowserTest.shortcut", "BrowserTest.scenario"])
  expect(command).toMatchObject({
    source: "src/browser/index.ts",
    signature: "Browser.Command(name: string, props: Browser.CommandProps, action: CommandAction)",
    example: expect.stringContaining('shortcut: { default: "Ctrl+Shift+Y"'),
    description: expect.stringContaining("press the assigned keys"),
    related: expect.arrayContaining(["Browser.ContentScript"]),
    commonErrors: expect.arrayContaining([expect.stringContaining("four suggested shortcuts")]),
  })
  expect(api("Chrome.Command")).toEqual(api("Browser.Command"))
  expect(api("ChromeTest.popup")).toEqual(api("BrowserTest.popup"))
  expect(api("ChromeTest.worker")).toEqual(api("BrowserTest.worker"))
  expect(api("Chrome.Storage.record")).toEqual(api("Browser.Storage.record"))
  expect(api("Firefox.Target")).toMatchObject({ module: "@lapeljs/core/firefox" })
  expect(api("Safari.Target")).toMatchObject({ module: "@lapeljs/core/safari" })
  expect(api("Safari.compile")).toMatchObject({ module: "@lapeljs/core/safari" })
  const menu = api("Browser.ContextMenu")
  if (!("testTools" in menu)) throw new Error("Missing context menu reference")
  expect(menu.testTools).toEqual(["BrowserTest.scenario"])
  expect(api("BrowserTest.scenario")).toMatchObject({
    module: "@lapeljs/core/browser/testing",
    source: "src/testing/browser.ts",
    example: expect.stringContaining("yield* keyboard.press(Shortcut)"),
    related: expect.arrayContaining([
      "BrowserTest.Page",
      "BrowserTest.Keyboard",
      "BrowserTest.Clipboard",
    ]),
  })
  expect(menu.description).toContain("choose the menu item")
  expect(api("Browser.closePopup")).toMatchObject({ hosts: ["popup"], permissions: [] })
  expect(run(["api", "not-a-symbol"], 1)).toMatchObject({ code: "UnknownSymbol", expected: names })
})

test("api connects Chrome entry points to their permissions, hosts and local test layer", () => {
  expect(run(["api", "Chrome.Worker"])).toMatchObject({
    hosts: ["worker"],
    related: expect.arrayContaining([
      "Chrome.sender",
      "Chrome.Navigation.committed",
      "Action.make",
    ]),
    testTools: expect.arrayContaining([
      "Test.worker",
      "BrowserTest.worker",
      "BrowserTest.workerHost",
    ]),
  })
  expect(api("Chrome.ContentScript")).toMatchObject({
    hosts: ["content"],
    permissions: [],
    related: expect.arrayContaining(["Chrome.context", "Browser.navigation", "Chrome.Overlay"]),
    testTools: expect.arrayContaining(["BrowserTest.scriptHost"]),
  })
  expect(run(["api", "Chrome.Overlay"])).toMatchObject({
    module: "@lapeljs/core/chrome",
    hosts: ["content"],
    permissions: [],
    related: expect.arrayContaining(["Chrome.ContentScript", "Browser.navigation"]),
    commonErrors: expect.arrayContaining([expect.stringContaining("closed by default")]),
    testTools: expect.arrayContaining(["BrowserTest.scriptHost", "BrowserTest.scenario"]),
  })
  for (const event of ["beforeNavigate", "committed", "historyChanged"])
    expect(api(`Chrome.Navigation.${event}`)).toMatchObject({
      hosts: ["worker"],
      permissions: ["webNavigation"],
    })
  for (const event of ["detached", "event"])
    expect(api(`Chrome.Debugger.${event}`)).toMatchObject({ permissions: ["debugger"] })
  expect(api("Chrome.Tabs.removed")).toMatchObject({ permissions: [] })
  for (const symbol of ["Browser.Storage", "Browser.Storage.record", "Binding.make"])
    expect(api(symbol)).toMatchObject({ hosts: ["content", "popup", "newtab", "worker"] })
  expect(api("Browser.Storage.record")).toMatchObject({
    permissions: ["storage"],
    testTools: expect.arrayContaining(["BrowserTest.storageRecord", "BrowserTest.Storage"]),
  })
  expect(api("Test.worker")).toMatchObject({ module: "@lapeljs/core/testing" })
  expect(api("BrowserTest.worker")).toMatchObject({ module: "@lapeljs/core/browser/testing" })
})

test("api connects popup actions, offline fixtures and installed controls", () => {
  expect(api("Browser.Popup")).toMatchObject({
    module: "@lapeljs/core/browser",
    related: expect.arrayContaining(["Chrome.Popup", "Panel.command"]),
  })
  expect(run(["api", "Chrome.Popup"])).toMatchObject({
    symbol: "Chrome.Popup",
    module: "@lapeljs/core/chrome",
    related: expect.arrayContaining(["Panel.command", "Panel.query", "Panel.mutation"]),
  })
  for (const symbol of ["Panel.commands", "Panel.command"])
    expect(api(symbol)).toMatchObject({
      module: "@lapeljs/core/browser",
      receiver: "Browser.Popup",
    })
  for (const symbol of ["Panel.query", "Panel.mutation"])
    expect(api(symbol)).toMatchObject({
      module: "@lapeljs/core/chrome",
      receiver: "Chrome.Popup",
      hosts: ["popup"],
      related: expect.arrayContaining(["Panel.commands"]),
      testTools: expect.arrayContaining(["BrowserTest.Popup"]),
    })
  expect(api("Storage.persistent")).toEqual(api("Browser.Storage.persistent"))
  expect(api("Fixture.compose")).toEqual(api("Test.Fixture.compose"))
  for (const service of ["Faults", "Clock"]) {
    expect(api(`Fixture.${service}`)).toEqual(api(`Test.Fixture.${service}`))
    expect(api(`Fixture.${service}`)).toMatchObject({
      related: expect.arrayContaining([`BrowserTest.${service}`]),
    })
  }
  expect(api("Fixture.Network")).toEqual(api("Test.Fixture.Network"))
  expect(api("Test.Fixture.compose")).toMatchObject({
    related: expect.arrayContaining(["BrowserTest.Network", "BrowserTest.Popup"]),
  })
  expect(run(["api", "BrowserTest.Popup"])).toMatchObject({
    methods: expect.arrayContaining([
      "popup.switch(name: string, options?: Match)",
      "popup.locator(...).expectChecked(value?: boolean)",
      "popup.expectScreenshot(name: string, options?: Compare)",
    ]),
  })
  expect(api("BrowserTest.Page")).toMatchObject({
    methods: expect.arrayContaining(["doc.overlay(host: string)", "doc.expectActive()"]),
  })
  expect(api("BrowserTest.Network")).toMatchObject({
    methods: expect.arrayContaining([expect.stringContaining("network.expectPending(")]),
  })
})

function scenarioDeclarations(example: (symbol: string) => string | undefined) {
  return `
    import { Action } from "@lapeljs/core"
    import * as Browser from "@lapeljs/core/browser"
    import * as Chrome from "@lapeljs/core/chrome"
    import * as BrowserTest from "@lapeljs/core/browser/testing"
    import * as Test from "@lapeljs/core/testing"
    import { Context, Effect, Schema } from "effect"
    class VisitLog extends Context.Service<VisitLog, {
      markSeen: (input: string) => Effect.Effect<void>
    }>()("VisitLog") {}
    import { UiSchema } from "effect/ui"
    const Page = ${example("Browser.ContentScript")}
    const Panel = ${example("Chrome.Popup")}
    const NewTab = ${example("Chrome.NewTab")}
    const Expansion = ${example("Browser.Storage.collection")}
    const Reader = ${example("Chrome.ContentScript")}
    const Capture = ${example("Chrome.Worker")}
    const Overlay = ${example("Chrome.Overlay")}
    const Message = UiSchema.TaggedEnum({ Ready: {}, Failed: {}, Loaded: { title: Schema.String } })
    const commands = Overlay.commands(Message, {
      Start: { uses: {}, run: () => Effect.succeed(Message.Ready()) }
    }, { onDefect: () => Message.Failed() })
    const Settings = Chrome.Worker("Settings", { entry: "./settings.ts", actions: {
      GetEnabled: Action.make({ from: [Panel], success: Schema.Boolean }),
      SetEnabled: Action.make({ from: [Panel], payload: Schema.Struct({ enabled: Schema.Boolean }) })
    } })
    const Enabled = ${example("Panel.query")}
    const Commands = ${example("Panel.mutation")}
    const fixture = ${example("Test.Fixture.compose")}
  `
}

test("the CLI’s installed examples register and issue the documented checks in order", async () => {
  const catalog = api()
  if (!("symbols" in catalog)) throw new Error("Missing catalog")
  const example = (symbol: string) => catalog.symbols.find((row) => row.symbol === symbol)?.example
  const upgrade = run(["api", "BrowserTest.Extension"])
  expect(upgrade).toMatchObject({
    module: "@lapeljs/core/browser/testing",
    description: expect.stringContaining("LAPEL_PREVIOUS_ZIP"),
    related: expect.arrayContaining(["BrowserTest.scenario", "BrowserTest.Storage"]),
  })
  expect(api("BrowserTest.scenario")).toMatchObject({
    related: expect.arrayContaining(["BrowserTest.Extension", "BrowserTest.Page"]),
    commonErrors: expect.arrayContaining([
      expect.stringContaining("--network none"),
      expect.stringContaining("--id Capture/GetSource --layer browser"),
    ]),
  })
  using temp = mkdtempDisposableSync(join(import.meta.dir, "api-installed-"))
  const file = join(temp.path, "scenarios.ts")
  const pin = "a".repeat(64)
  writeFileSync(
    file,
    `
    ${scenarioDeclarations(example)}
    const reviewedSha256 = "${pin}"
    export const popup = ${example("BrowserTest.Popup")}
    export const overlay = ${example("BrowserTest.Network")}
    export const fresh = ${example("BrowserTest.Page")}
    export const upgrade = ${upgrade.example}
  `,
  )
  const cases = await import(file)
  // Record public service requests without a browser, ZIP or storage access.
  async function steps(item: BrowserScenario) {
    const requests: BrowserStep[] = []
    await Effect.runPromise(
      runScenario(item, (request) =>
        Effect.sync(() => {
          requests.push(request)
        }),
      ),
    )
    return requests
  }
  expect(cases.fresh).toMatchObject({
    id: "Reader",
    covers: ["Capture/GetSource"],
    installation: { network: "offline", origins: ["https://example.test"] },
  })
  const fresh = await steps(cases.fresh)
  expect(fresh[0]).toMatchObject({
    op: "page.open",
    url: "https://example.test/article",
    responses: [{ url: "https://example.test/items", json: [{ id: 1 }] }],
    viewport: { width: 800, height: 480 },
    media: { reducedMotion: "reduce" },
  })
  expect(fresh.slice(1)).toEqual([
    { op: "page.expectScript", script: "Reader" },
    {
      op: "page.expectAction",
      script: "Reader",
      action: "Capture/GetSource",
      payload: null,
      success: "https://example.test",
    },
    { op: "page.history", kind: "pushState", url: "https://example.test/next" },
    { op: "page.permission", permission: { name: "notifications", state: "denied" } },
    { op: "page.fetch", url: "https://example.test/items" },
  ])
  // Use the grading path too. Matching an expected label on a different locator must not count.
  function interaction(steps: BrowserStep[], id: string) {
    const observe = controlObserver()
    const controls = steps
      .filter((step) => step.op === "popup.control" || step.op === "page.control")
      .map((step) => ({ ...cdp, op: step.op, ...observe(step) }))
    return commandJourney(id, controls)
  }
  expect(cases.popup.covers).toEqual(["Panel/Save"])
  const popup = await steps(cases.popup)
  expect(popup.slice(0, 2)).toMatchObject([
    { op: "fixture.service", route: { method: "GET", url: "https://example.test/status" } },
    { op: "storage.seed", values: { enabled: false } },
  ])
  expect(interaction(popup, "Panel/Save")).toMatchObject({
    input: "click",
    outcome: "popup.control",
    assertion: "expectChecked",
  })
  expect(popup.slice(-5)).toMatchObject([
    { control: { kind: "screenshot", name: "enabled" } },
    { control: { kind: "preview", width: 320, height: 420 } },
    { control: { kind: "expectNoLoopingAnimations" } },
    { control: { kind: "endPreview" } },
    { op: "popup.close" },
  ])
  expect(cases.overlay.covers).toEqual(["Overlay/Start"])
  const overlay = await steps(cases.overlay)
  expect(interaction(overlay, "Overlay/Start")).toMatchObject({
    input: "click",
    outcome: "page.control",
    assertion: "expectText",
  })
  expect(cases.upgrade.installation.previous).toEqual({ sha256: pin })
  const replacement = await steps(cases.upgrade)
  expect(replacement.map(({ op }) => op)).toEqual([
    "extension.installPrevious",
    "storage.seed",
    "storage.checkpoint",
    "extension.upgrade",
    "extension.expectSameId",
    "storage.expectUnchanged",
    "storage.expectRaw",
    "page.open",
    "page.expectScript",
    "page.expectAction",
  ])
})

// Keep the compiler out of the CLI. Verify the checked-in call parameters and binding
// types through the same package entry points that an extension imports.
test("installed TypeScript signatures and examples agree with the public API", async () => {
  const catalog = api()
  if (!("symbols" in catalog)) throw new Error("Missing catalog")
  const symbols = catalog.symbols
  const example = (id: string) => symbols.find((row) => row.symbol === id)?.example
  // Inspect the actual scenario receivers. The service exports themselves are just string keys.
  const services = symbols
    .filter(({ symbol }) => /^BrowserTest\.[A-Z]/.test(symbol))
    .map(({ symbol }) => ({
      symbol,
      name: symbol.slice("BrowserTest.".length).replace(/^[A-Z]/, (letter) => letter.toLowerCase()),
    }))
  const receivers = [
    ...services.map(({ symbol, name }) => ({ symbol, name, expression: `services.${name}` })),
    { symbol: "Test.Fixture.compose", name: "fixture", expression: "fixture" },
    { symbol: "BrowserTest.Page", name: "doc", expression: "doc" },
    { symbol: "BrowserTest.Page", name: "doc.locator(...)", expression: 'doc.locator("output")' },
    {
      symbol: "BrowserTest.Popup",
      name: "popup.locator(...)",
      expression: 'services.popup.locator("output")',
    },
  ]
  using temp = mkdtempDisposableSync(resolve(import.meta.dir, "../../../../.lapel-api-"))
  const file = join(temp.path, "consumer.ts")
  writeFileSync(join(temp.path, "backup.ts"), "export const makeBackup = () => []\n")
  writeFileSync(
    file,
    `
    ${scenarioDeclarations(example)}
    import { Binding, Extension } from "@lapeljs/core"
    import * as Activation from "@lapeljs/core/chrome/activation"
    import * as Firefox from "@lapeljs/core/firefox"
    import * as Safari from "@lapeljs/core/safari"
    import implementation from "../examples/markdown-it/src/Panel.ts"
    import { Locator } from "effect/ui/testing"
    import { Html } from "effect/ui/html"
    const SharedPanel = ${example("Browser.Popup")}
    {
      const Panel = SharedPanel
      const Commands = ${example("Panel.commands")}
      Commands.Read.make()
      // @ts-expect-error Only a Chrome popup declares worker queries.
      Panel.query
      // @ts-expect-error Only a Chrome popup declares worker mutations.
      Panel.mutation
    }
    declare const doc: BrowserTest.Document
    type Uses = { ${services.map(({ symbol, name }) => `${name}: typeof ${symbol}`).join("; ")} }
    declare const services: Parameters<Parameters<typeof BrowserTest.scenario<Uses>>[1]["run"]>[0]
    const component = Html.component({
      name: "Notes", model: Schema.Struct({}), message: Message
    }).make({
      init: ($) => $.set({}).run(commands.Start.make()),
      update: { Ready: ($) => $.model, Failed: ($) => $.model, Loaded: ($) => $.model },
      view: (h) => h.p("Notes")
    })
    const Tracker = Chrome.ContentScript("Tracker", {
      entry: "./tracker.ts", injection: "automatic", world: "isolated",
      matches: ["https://example.test/*"], runAt: "document_start"
    })
    // @ts-expect-error Only an overlay owns a content UI command table.
    Tracker.commands
    // @ts-expect-error An overlay requires a component, commands and a mount.
    Overlay.implement(Effect.void)
    const workerEntry = ${example("Chrome.sender")}
    declare const reviewedSha256: string
    // @ts-expect-error A worker is only a browser scenario target with an installation.
    BrowserTest.scenario("MissingInstall", { target: Capture, uses: { page: BrowserTest.Page }, run: () => Effect.void })
    // @ts-expect-error A worker action belongs in covers, not the primary target.
    BrowserTest.scenario("ActionTarget", { target: Capture.GetSource, installation: { network: "offline", origins: [] }, uses: { page: BrowserTest.Page }, run: () => Effect.void })
    const Observer = Chrome.Worker("Observer", { entry: "./observer.ts", permissions: {
      webNavigation: "Refresh the reader on navigation", debugger: "Observe debug sessions"
    } })
    const Preferences = ${example("Browser.Storage.record")}
    declare const newTabEntry: Parameters<typeof BrowserTest.newTab>[0]
    declare const overlayEntry: Parameters<typeof BrowserTest.overlay>[0]
    declare const Keys: Activation.Activation<{ readonly follow: (next: () => void) => void }>
    declare function snapshotPage(destination: string): void
    declare function pauseReader(destination: string): void
    declare function refreshPage(url?: string): void
    const Shortcut = ${example("Browser.Command")}
    const LastTitle = ${example("Browser.Storage")}
    const extension = ${example("Extension.make")}
    const story = Effect.void, scene = Effect.void, play = Effect.void
    BrowserTest.action(Capture.GetSource, () => Effect.succeed("https://example.test"))
    // @ts-expect-error A worker action cannot fail at the content script injection stage.
    BrowserTest.action(Capture.GetSource, { transportFailure: "inject" })
    // @ts-expect-error The handler must implement the declared string result.
    BrowserTest.worker(Capture, { GetSource: () => Effect.succeed(42) })
    ${symbols.map((row) => `void (${row.example})`).join("\n")}
    ${receivers.map(({ expression }) => expression).join("\n")}
    ${symbols.map((row) => (row.receiver === "Browser.Popup" ? `Shared${row.symbol}` : row.symbol)).join("\n")}
  `,
  )
  await using compiler = new API()
  await using snapshot = await compiler.createSnapshot({
    createPrograms: [
      {
        rootFiles: [file],
        compilerOptions: {
          types: ["bun", "chrome"],
          module: ModuleKind.Preserve,
          target: ScriptTarget.ES2024,
          strict: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          skipLibCheck: true,
        },
      },
    ],
  })
  const [project] = snapshot.getProjects()
  if (!project) throw new Error("Missing compiler project")
  const { program, checker } = project
  expect(await program.getSyntacticDiagnostics(file)).toEqual([])
  expect(await program.getSemanticDiagnostics(file)).toEqual([])
  const source = await program.getSourceFile(file)
  if (!source) throw new Error("Missing public API consumer")
  const generated: Record<string, { source: string; signature: string; methods?: string[] }> = {}
  const flags = TypeFormatFlags.NoTruncation | TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
  for (const [i, statement] of source.statements.slice(-symbols.length).entries()) {
    const row = symbols[i]
    if (!row || !isExpressionStatement(statement)) throw new Error("Missing symbol reference")
    const type = await checker.getTypeAtLocation(statement.expression)
    const calls = await checker.getSignaturesOfType(type, SignatureKind.Call)
    const reference = await checker.getSymbolAtLocation(statement.expression)
    const target =
      reference && reference.flags & SymbolFlags.Alias
        ? await checker.getAliasedSymbol(reference)
        : reference
    const declaration = [calls[0]?.declaration, target?.valueDeclaration].find((handle) =>
      handle?.path.includes("/packages/lapel/src/"),
    )
    if (!declaration) throw new Error(`Missing declaration for ${row.symbol}`)
    const source = declaration.path.slice(declaration.path.lastIndexOf("/src/") + 1)
    // Large inferred returns expand private implementation details. Keep the call parameters.
    const variants: string[] = []
    for (const call of calls) {
      const signature = await checker.signatureToString(call, statement, flags)
      variants.push(row.symbol + signature.replace(/\): .{180,}$/s, ")"))
    }
    const signature = variants.length
      ? variants.join("\n")
      : `${row.symbol}: ${await checker.typeToString(type, statement, flags)}`
    generated[row.symbol] = { source, signature }
  }
  const handles = source.statements.slice(-symbols.length - receivers.length, -symbols.length)
  for (const [i, statement] of handles.entries()) {
    const receiver = receivers[i]
    if (!receiver || !isExpressionStatement(statement)) throw new Error("Missing service receiver")
    const row = generated[receiver.symbol]
    if (!row) throw new Error(`Missing service entry for ${receiver.symbol}`)
    const type = await checker.getTypeAtLocation(statement.expression)
    const methods: string[] = []
    for (const member of await checker.getPropertiesOfType(type)) {
      const method = await checker.getTypeOfSymbolAtLocation(member, statement.expression)
      for (const call of await checker.getSignaturesOfType(method, SignatureKind.Call)) {
        const signature = await checker.signatureToString(call, statement, flags)
        methods.push(`${receiver.name}.${member.name}${signature.replace(/\): .*$/s, ")")}`)
      }
    }
    if (!methods.length) throw new Error(`Missing methods for ${receiver.name}`)
    row.methods = [...(row.methods ?? []), ...methods.sort()]
  }
  if (process.env.LAPEL_UPDATE_SIGNATURES === "1") {
    const path = resolve(import.meta.dir, "../../src/cli/discovery/signatures.json")
    const format = Bun.spawnSync([process.execPath, "fmt", "--stdin-filepath", path], {
      stdin: Buffer.from(JSON.stringify(generated)),
    })
    expect(format.exitCode, format.stderr.toString()).toBe(0)
    writeFileSync(path, format.stdout)
    return
  }
  expect(generated).toEqual(signatures)
})

test("api symbols resolve against public module exports", async () => {
  const catalog = api()
  if (!("symbols" in catalog)) throw new Error("Missing catalog")
  for (const row of catalog.symbols) {
    const path = row.symbol.split(".")
    if (row.module !== "@lapeljs/core") path.shift()
    let member = await import(row.module)
    if (row.receiver) member = member.Popup("Panel", { title: "Notes", entry: "./Panel.ts" })
    for (const key of path) {
      expect(Object.hasOwn(member, key), row.symbol).toBe(true)
      member = member[key]
    }
    expect(member).toBeDefined()
  }
})

test("inspect reports an overlay as an automatic script and resolves its UI commands", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "overlay-"))
  const path = join(temp.path, "extension.ts")
  writeFileSync(
    path,
    `
    import { Extension } from "@lapeljs/core"
    import { Overlay } from "../../shadow/fixture.ts"
    export default Extension.make("Notes", { name: "Notes", version: "1" }, Overlay)
  `,
  )
  const report = run(["inspect", path])
  expect(report.scripts).toContainEqual(expect.objectContaining({ id: "Overlay", shadow: true }))
  expect(report.nodes).toContainEqual(
    expect.objectContaining({
      id: "Overlay",
      host: "content",
      type: "Browser.ContentScript",
      automatic: expect.objectContaining({ runAt: "document_start" }),
    }),
  )
  expect(report.nodes).toContainEqual(
    expect.objectContaining({
      id: "Overlay/Read",
      owner: "Overlay",
      host: "content",
      uses: expect.arrayContaining([expect.objectContaining({ id: "Document" })]),
    }),
  )
})

test("Markdown It reports the real popup command, action schemas and incoming menu costs", () => {
  const path = resolve(import.meta.dir, "../../../../examples/markdown-it/extension.ts")
  const panel = run(["inspect", path, "--id", "Panel/CopyPage"])
  expect(panel).toMatchObject({
    host: "popup",
    definition: "src/PanelCommands.ts",
    implementation: "src/Panel.ts",
  })
  expect(panel.missingLayers).toEqual(["browser"])
  expect(panel.tests).toContainEqual({
    id: "Panel/CopyPage",
    layer: "toolbar",
    file: "lapel.tests.ts",
  })
  expect(panel.tests).toContainEqual({
    id: "Panel/CopyPage",
    layer: "play",
    file: "test/Panel.cases.ts",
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
  const menu = run(["inspect", path, "--id", "copy-selection-as-markdown"])
  expect(menu.tests).toContainEqual({
    id: "copy-selection-as-markdown",
    name: "CopySelection",
    file: "test/Browser.cases.ts",
    layer: "browser",
    uses: ["clipboard", "menu", "page", "storage"],
  })
  expect(menu.missingLayers).not.toContain("browser")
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
})

test("a planned shortcut reaches the content action with relative paths and its injection costs", () => {
  const selected = run(["inspect", entry, "--id", "mark-page"])
  expect(selected).toMatchObject({
    id: "mark-page",
    host: "worker",
    permissions: ["activeTab", "scripting"],
    tests: [],
    missingLayers: ["story", "scene", "play", "toolbar", "browser"],
  })
  expect(selected.uses[0]).toMatchObject({
    id: "Page/Mark",
    host: "content",
    definition: "resources.ts",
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
})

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
  target: { name: "chrome" },
  metadata: { name: "Sample", version: "1" },
  commandProps: {},
  omissions: [],
  popup,
  bindings,
  scripts: [],
  menus: [],
  commands: [],
  manifest: {
    manifest_version: 3,
    name: "Sample",
    version: "1",
    permissions: [],
    minimum_chrome_version: "106",
  },
  resources: [
    { id: "Sample/Panel", type: "Browser.Popup" },
    { id: "Sample/Panel/Copy", type: "Browser.PopupCommand" },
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
  expect(panel.missingLayers).toEqual(["story", "scene", "toolbar", "browser"])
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

test("Safari charges a shared clipboard binding only in the popup and reports the content gesture", () => {
  const safari: Plan = {
    ...graph,
    target: { name: "safari" },
    bindings: bindings.map((edge) =>
      edge.to === "Clipboard/write" && edge.host === "content"
        ? { ...edge, requiresUserGesture: true }
        : edge,
    ),
  }
  const page = inspect(safari, import.meta.path, tests, "Page/Copy")
  if (!("dependencies" in page)) throw new Error("Missing dependencies")
  expect(page.permissions).toEqual([])
  expect(page.dependencies[0]?.uses).toContainEqual(
    expect.objectContaining({
      id: "Clipboard/write",
      host: "content",
      requiresUserGesture: true,
      permissions: [],
    }),
  )
  expect(inspect(safari, import.meta.path, tests, "Panel/Copy")).toMatchObject({
    permissions: ["activeTab", "clipboardWrite", "scripting"],
  })
})

test("the full graph retains plan fields, localizes paths and agrees with check", () => {
  const full = inspect(graph, import.meta.path, tests)
  if (!("nodes" in full)) throw new Error("Missing graph")
  expect(full.popup).toMatchObject({ entry: "Panel.ts", styles: ["dark theme.css"] })
  expect(full.bindings).toEqual(graph.bindings)
  expect(Schema.is(Inspection)({ ...full, ok: true, revision: "a".repeat(64) })).toBe(true)
  expect(JSON.stringify(full)).not.toContain("file:")
  expect(graph.popup?.entry).toStartWith("file:")
})
