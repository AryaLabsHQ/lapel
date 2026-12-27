import { version as effectVersion } from "effect/package.json" with { type: "json" }
import { name, version } from "../../../package.json" with { type: "json" }
import type { Permission } from "../../capability.ts"
import { Diagnostic } from "../protocol.ts"
import signatures from "./signatures.json" with { type: "json" }

type SymbolName = keyof typeof signatures

interface Entry {
  readonly symbol: SymbolName
  readonly source: string
  readonly signature: string
  readonly related: readonly SymbolName[]
  readonly commonErrors: readonly string[]
  readonly module: string
  readonly hosts: readonly ("content" | "popup" | "worker" | "test" | "plan")[]
  readonly permissions: readonly Permission[]
  readonly description: string
  readonly example: string
  readonly testTools: readonly SymbolName[]
}

const content = ["content"] as const
const popup = ["popup"] as const
const both = ["content", "popup"] as const
const remote = ["activeTab", "scripting"] as const
const browser = "@lapeljs/core/browser"
const harness = "@lapeljs/core/browser/testing"
const catalog: Entry[] = []

function describe(
  module: string,
  symbol: SymbolName,
  hosts: Entry["hosts"],
  permissions: Entry["permissions"],
  description: string,
  example: string,
  related: readonly SymbolName[],
  commonErrors: readonly string[],
  testTools: readonly SymbolName[] = [],
) {
  catalog.push({
    symbol,
    ...signatures[symbol],
    module,
    hosts,
    permissions,
    description,
    example,
    related,
    commonErrors,
    testTools,
  })
}

describe(
  name,
  "Extension.make",
  ["plan"],
  [],
  "Start from the resources yielded by the root Effect. Registration must be synchronous.",
  'Extension.make("Notes", { name: "Notes", version: "1.0.0", targets: [Chrome.Target(), Firefox.Target({ id: "notes@example.org" }), Safari.Target()] }, Shortcut)',
  [
    "Extension.at",
    "Extension.plan",
    "Chrome.Target",
    "Firefox.Target",
    "Safari.Target",
    "Browser.Command",
    "Browser.Popup",
  ],
  ["Duplicate resource ids or asynchronous registration fail planning."],
  ["Test.toolbar", "BrowserTest.scenario"],
)
describe(
  name,
  "Extension.at",
  ["plan"],
  [],
  "Resolve relative entries from a module URL when using the programmatic planner.",
  "Extension.at(extension, import.meta.url)",
  ["Extension.make"],
  ["Resolve relative paths from the extension module URL."],
)
describe(
  name,
  "Extension.plan",
  ["plan"],
  [],
  "Resolve the reachable resources for each declared target before compiling a manifest.",
  "Extension.plan(extension)",
  ["Extension.make", "Chrome.compile", "Firefox.compile", "Safari.compile"],
  ["Declare each target once and use Extension.at for relative entries."],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.Target",
  ["plan"],
  [],
  "Include Chrome in the extension’s targets. Omitting targets selects Chrome alone.",
  "Chrome.Target()",
  [
    "Firefox.Target",
    "Safari.Target",
    "Extension.make",
    "Chrome.compile",
    "Chrome.Worker",
    "Chrome.ContentScript",
  ],
  ["An explicit targets list replaces the default."],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.Worker",
  ["worker"],
  [],
  "Declare one Chrome service worker. Default-export Capture.implement(setup) from its entry. Register listeners synchronously in the scoped Effect and fork continuing work with Effect.forkScoped.",
  'Chrome.Worker("Capture", { entry: "./worker.ts", permissions: { storage: "Save captures" }, hosts: { "https://example.test/*": "Read captures from this site" } })',
  ["Chrome.Target", "Chrome.ContentScript", "Browser.Popup"],
  [
    "Use a nonempty reason for every API permission and host. Host patterns must end in /*.",
    "The worker is Chrome-only. Use the same declaration for registration and implementation.",
  ],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.ContentScript",
  content,
  [],
  "Run a scoped Effect automatically on matching pages in Chrome. Default-export Reader.implement(setup) from the entry. For on-demand actions use Browser.ContentScript.",
  'Chrome.ContentScript("Reader", { entry: "./reader.ts", injection: "automatic", world: "isolated", matches: ["https://example.test/*"], runAt: "document_start" })',
  ["Chrome.Worker", "Browser.ContentScript"],
  [
    "Automatic scripts need match patterns and a runAt of document_start, document_end or document_idle.",
    "Use the isolated world. Automatic scripts do not declare an action table.",
  ],
)
describe(
  "@lapeljs/core/firefox",
  "Firefox.Target",
  ["plan"],
  [],
  "Include Firefox desktop in the extension’s targets with a stable add-on identifier.",
  'Firefox.Target({ id: "notes@example.org" })',
  ["Chrome.Target", "Safari.Target", "Extension.make", "Firefox.compile"],
  [
    "Declare the target before selecting it with --target firefox.",
    "Set dataCollection explicitly before creating a Firefox ZIP.",
  ],
)
describe(
  "@lapeljs/core/safari",
  "Safari.Target",
  ["plan"],
  [],
  "Include Safari 27 or later on macOS in the extension’s targets.",
  "Safari.Target()",
  ["Chrome.Target", "Firefox.Target", "Extension.make", "Safari.compile"],
  ["Declare the target before selecting it with --target safari."],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.compile",
  ["plan"],
  [],
  "Compile the Chrome view of an extension graph into a plan with an MV3 manifest.",
  "Effect.flatMap(Extension.plan(extension), Chrome.compile)",
  ["Extension.plan", "Chrome.Target"],
  ["The graph must include Chrome."],
)
describe(
  "@lapeljs/core/firefox",
  "Firefox.compile",
  ["plan"],
  [],
  "Compile the Firefox desktop view of an extension graph into a plan with an MV3 manifest.",
  "Effect.flatMap(Extension.plan(extension), Firefox.compile)",
  ["Extension.plan", "Firefox.Target"],
  ["The graph must include Firefox."],
)
describe(
  "@lapeljs/core/safari",
  "Safari.compile",
  ["plan"],
  [],
  "Compile the Safari desktop view of an extension graph into a plan with an MV3 manifest.",
  "Effect.flatMap(Extension.plan(extension), Safari.compile)",
  ["Extension.plan", "Safari.Target"],
  ["The graph must include Safari."],
)
describe(
  browser,
  "Browser.Capability",
  ["plan"],
  [],
  "Select a capability to check while planning a target.",
  "Browser.Capability.serviceWorker",
  ["Browser.whenSupported", "Browser.matchCapability"],
  ["Use a declared capability, such as serviceWorker or eventPage."],
)
describe(
  browser,
  "Browser.whenSupported",
  ["plan"],
  [],
  "Register a declaration only on targets that support the capability. An optional binding resolves to undefined if the capability is unavailable in the target browser or the host where the handler runs.",
  "Browser.whenSupported(Browser.Capability.serviceWorker, Shortcut)",
  ["Browser.Capability", "Browser.matchCapability"],
  ["Declarations used by another resource can still be reachable."],
)
describe(
  browser,
  "Browser.matchCapability",
  ["plan"],
  [],
  "Resolve one of two declarations for the selected target.",
  "Browser.matchCapability(Browser.Capability.eventPage, { supported: Shortcut, unsupported: Effect.void })",
  ["Browser.Capability", "Browser.whenSupported"],
  ["Both branches must be synchronous declarations."],
)
describe(
  name,
  "Action.make",
  content,
  [],
  "Declare the message codecs. Omitted payload and success are void. Omitted error is never.",
  "Action.make({ success: Schema.String })",
  ["Browser.ContentScript", "Binding.make"],
  ["The input, success and error must match the declared codecs."],
  ["BrowserTest.action"],
)
describe(
  name,
  "Binding.make",
  both,
  [],
  "Compose named dependencies. Each caller must support the nested bindings and incurs their permissions.",
  'Binding.make("Copy", { uses: { write: Browser.Clipboard.write }, run: ({ write }, text: string) => write(text) })',
  ["Browser.Storage", "Browser.Clipboard.write"],
  ["A dependency cycle, duplicate binding id or incompatible host fails planning."],
  ["BrowserTest.popup"],
)
describe(
  browser,
  "Browser.ContentScript",
  content,
  remote,
  "Declare actions and export the complete Page.implement table from the entry. Only remote calls require injection permissions. Sibling calls are local.",
  'Browser.ContentScript("Page", { entry: "./src/Page.ts", injection: "on-demand", world: "isolated", actions: { Read: Action.make({ success: Schema.String }), Copy: Action.make({}) } })',
  ["Action.make", "Browser.Command", "Browser.ContextMenu", "Chrome.ContentScript"],
  [
    "The entry must default-export one implementation for every declared action.",
    "Actions cannot call siblings from another content script.",
  ],
  ["BrowserTest.action", "Test.toolbar", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.Command",
  ["worker"],
  remote,
  "Dispatch a keyboard command to a content action with no payload. Bind the returned command’s shortcut in a popup to read the assigned keys. BrowserTest.shortcut only supplies that value. To check dispatch, focus a fixture page in an isolated browser, press the assigned keys and verify the action runs once.",
  'Browser.Command("copy", { description: "Copy title", shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" } }, Page.Copy)',
  ["Browser.ContentScript", "Action.make", "Browser.ContextMenu", "Browser.openShortcuts"],
  [
    "The target must accept a void payload.",
    "A shortcut needs a default key combination. Chrome does not allow Ctrl and Alt together.",
    "Chrome and Safari allow at most four suggested shortcuts per extension.",
  ],
  ["BrowserTest.shortcut", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.ContextMenu",
  ["worker"],
  [...remote, "contextMenus"],
  "Dispatch a menu click to a content action with no payload. Chrome and Safari use contextMenus and Firefox uses menus. To check dispatch, right-click a matching page, frame or selection in an isolated browser, choose the menu item and verify the action runs once.",
  'Browser.ContextMenu("copy-title", { title: "Copy title", contexts: ["page"] }, Page.Copy)',
  ["Browser.Command", "Browser.ContentScript"],
  ["Use a nonempty, unique list of page, frame or selection contexts."],
  ["BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.Popup",
  popup,
  [],
  "Declare one toolbar popup. Default-export Panel.implement with Panel.commands(message, table, { onDefect }) for Effect UI, or Panel.mount(root => setup) for a custom tree managed by a scoped Effect.",
  'Browser.Popup("Panel", { entry: "./src/Panel.ts", title: "Notes" })',
  ["Browser.closePopup", "Browser.openShortcuts", "Browser.ContentScript"],
  [
    "Only one popup can own the toolbar action.",
    "The component and its commands must share a message schema.",
  ],
  ["Test.story", "Test.scene", "BrowserTest.popup", "Test.toolbar", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.Storage",
  both,
  ["storage"],
  "Read and write versioned, schema-checked values. Only reachable reads and writes require storage.",
  'Browser.Storage("lastTitle", { version: 1, schema: Schema.String })',
  ["Binding.make"],
  [
    "Use a positive integer version. Missing records and unsupported versions are typed StorageError failures.",
  ],
  ["BrowserTest.storage", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.Clipboard.write",
  both,
  ["clipboardWrite"],
  "Write text from a focused, secure document. Safari content scripts require a user gesture even when the popup has clipboardWrite.",
  "{ write: Browser.Clipboard.write }",
  ["Binding.make", "Browser.document"],
  ["An insecure or unfocused document cannot write to the clipboard."],
  ["BrowserTest.clipboard", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.ContentUI",
  content,
  [],
  "Start a scoped UI session in the active document. Call ready after setup.",
  'Browser.ContentUI("Notice", { uses: {}, run: (_, { ready }) => Effect.sync(ready).pipe(Effect.andThen(Effect.never)) })',
  ["Browser.ContentScript", "Browser.document"],
  ["Completing before ready is a defect."],
  ["Test.toolbar", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.document",
  content,
  [],
  "Access the current document from a content action or UI session.",
  "{ doc: Browser.document }",
  ["Browser.ContentUI", "Browser.ContentScript"],
  ["A popup cannot bind the content document."],
  ["Test.toolbar", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.closePopup",
  popup,
  [],
  "Close the current extension popup.",
  "{ close: Browser.closePopup }",
  ["Browser.Popup"],
  ["Content actions cannot close the popup."],
  ["BrowserTest.popup"],
)
describe(
  browser,
  "Browser.openShortcuts",
  popup,
  [],
  "Open the browser’s keyboard shortcut settings.",
  "{ open: Browser.openShortcuts }",
  ["Browser.Popup", "Browser.Command"],
  [
    "Only popup commands can open shortcut settings.",
    "Safari does not support this operation. Guard it with Browser.whenSupported.",
  ],
  ["BrowserTest.popup"],
)
describe(
  harness,
  "BrowserTest.popup",
  ["test"],
  [],
  "Mount the popup implementation in a scoped HtmlPlay. Select a target and supply fixtures for each used browser capability.",
  'BrowserTest.popup(implementation, { target: Firefox.Target({ id: "notes@example.org" }), bindings: [BrowserTest.action(Page.Read, () => Effect.succeed("Title"))] })',
  ["Browser.Popup", "Test.play"],
  ["Missing, duplicate or unplanned fixtures produce FixtureError."],
)
describe(
  harness,
  "BrowserTest.action",
  ["test"],
  [],
  "Respond at the content endpoint with the action’s typed result.",
  'BrowserTest.action(Page.Read, () => Effect.succeed("Title"))',
  ["BrowserTest.popup", "Action.make"],
  ["A reply that fails schema validation raises TransportError."],
)
describe(
  harness,
  "BrowserTest.storage",
  ["test"],
  [],
  "Set initial storage or simulate a failed write.",
  'BrowserTest.storage(LastTitle, { initial: "Title", failWrites: "WriteFailed" })',
  ["BrowserTest.popup", "Browser.Storage"],
  ["A fixture must use the same storage declaration as the popup."],
)
describe(
  harness,
  "BrowserTest.shortcut",
  ["test"],
  [],
  "Supply the shortcut assigned to a command.",
  'BrowserTest.shortcut(Shortcut, "Ctrl+Shift+Y")',
  ["BrowserTest.popup", "Browser.Command"],
  ["A fixture must use the planned command’s shortcut binding."],
)
describe(
  harness,
  "BrowserTest.clipboard",
  ["test"],
  [],
  "Observe attempted and successful clipboard writes separately.",
  "BrowserTest.clipboard()",
  ["BrowserTest.popup", "Browser.Clipboard.write"],
  ["Only register the fixture if a popup command uses the clipboard."],
)
describe(
  "@lapeljs/core/testing",
  "Test.forTargets",
  ["test"],
  [],
  "Run a case only on the listed targets. Shared cases need no selection.",
  'Test.forTargets(["firefox"], Test.play("Panel/Copy", import.meta.url, play))',
  ["Test.story", "Test.scene", "Test.play", "Test.toolbar", "Test.chrome"],
  ["Select at least one distinct target. Test.chrome fixtures only support Chrome."],
)
describe(
  "@lapeljs/core/testing",
  "Test.story",
  ["test"],
  [],
  "Register a model and command test using Story from effect/ui/testing.",
  'Test.story("Panel/Copy", import.meta.url, story)',
  ["Test.scene", "Test.play"],
  ["Register a scoped Effect with a local source URL."],
)
describe(
  "@lapeljs/core/testing",
  "Test.scene",
  ["test"],
  [],
  "Register a rendered view test using HtmlScene from effect/ui/html/testing.",
  'Test.scene("Panel/Copy", import.meta.url, scene)',
  ["Test.story", "Test.play"],
  ["Register a scoped Effect with a local source URL."],
)
describe(
  "@lapeljs/core/testing",
  "Test.play",
  ["test"],
  [],
  "Register a mounted popup test using BrowserTest.popup.",
  'Test.play("Panel/Copy", import.meta.url, play)',
  ["Test.scene", "Test.toolbar", "BrowserTest.popup"],
  ["Use the implementation returned by Panel.implement."],
)
describe(
  "@lapeljs/core/testing",
  "Test.toolbar",
  ["test"],
  [],
  "Open a fixture page and the installed toolbar popup on Chrome or Firefox. Click one control and assert visible text. The fixture intercepts clipboard writes.",
  'Test.toolbar("Panel/Copy", import.meta.url, { html: "<h1>Notes</h1>", click: "button", expect: { selector: "output", text: "Notes" } })',
  ["BrowserTest.scenario", "Test.chrome", "Test.forTargets"],
  [
    "Use a private Linux display for Firefox. Use a browser scenario for native input or clipboard content.",
  ],
)
describe(
  "@lapeljs/core/testing",
  "Test.chrome",
  ["test"],
  [],
  "Register a local fixture and popup assertion for the isolated Chrome session.",
  'Test.chrome("Panel/Copy", import.meta.url, { html: "<h1>Notes</h1>", click: "button", expect: { selector: "output", text: "Notes" } })',
  ["Test.play"],
  ["The active development session must have loaded the current revision."],
)

const services = [
  [
    "BrowserTest.Page",
    "page",
    "Open or navigate a local HTML fixture. Select text, click and check attached or absent elements in the current document or a srcdoc frame.",
    "Navigation invalidates earlier document handles.",
  ],
  [
    "BrowserTest.Keyboard",
    "keyboard",
    "Press the shortcut assigned to a command in the isolated browser. Pass keys to require a specific assignment.",
    "The command must have an assigned shortcut and a private display.",
  ],
  [
    "BrowserTest.Menu",
    "menu",
    "Choose a declared context menu item on a page, selection or frame.",
    "Use a matching menu context and identify the frame with its CSS selector.",
  ],
  [
    "BrowserTest.Popup",
    "popup",
    "Open the toolbar popup, click a control, check text and close the popup.",
    "Open the declared popup before addressing its controls.",
  ],
  [
    "BrowserTest.Clipboard",
    "clipboard",
    "Check the isolated clipboard for exact text or a substring.",
    "A native clipboard check requires a private display and nonempty expected text.",
  ],
  [
    "BrowserTest.Storage",
    "storage",
    "Compare the encoded value and version with expect, or check selected primitive JSON fields with expectFields.",
    "For dynamic records, select stable fields and use contains only for string fields.",
  ],
  [
    "BrowserTest.Background",
    "background",
    "Terminate the background process and check that a subsequent trigger wakes it.",
    "Trigger the extension before checking that the background is running.",
  ],
] as const
for (const [symbol, alias, description, error] of services) {
  describe(
    harness,
    symbol,
    ["test"],
    [],
    description,
    `{ ${alias}: ${symbol} }`,
    ["BrowserTest.scenario"],
    [error],
  )
}
describe(
  harness,
  "BrowserTest.scenario",
  ["test"],
  [],
  "Register a scoped Effect for the browser layer in lapel.tests.ts. Declare the services it uses and check an observable result after triggering its target.",
  'BrowserTest.scenario("CopyTitle", { target: Shortcut, source: import.meta.url, uses: { page: BrowserTest.Page, keyboard: BrowserTest.Keyboard, clipboard: BrowserTest.Clipboard }, run: ({ page, keyboard, clipboard }) => Effect.gen(function* () { yield* page.open({ html: "<title>Notes</title>" }); yield* keyboard.press(Shortcut); yield* clipboard.expectText("Notes") }) })',
  services.map(([symbol]) => symbol),
  [
    "Choose a reachable command, context menu or popup and a unique scenario name for that target.",
    "An isolated display is required for system keyboard, menu and clipboard checks.",
  ],
)

catalog.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

export function api(symbol?: string) {
  const release = { package: name, version, effectVersion }
  if (symbol === undefined) return { ...release, symbols: catalog }
  const canonical = symbol.replace(/^Chrome(Test)?\./, "Browser$1.")
  const selected =
    catalog.find((item) => item.symbol === symbol) ??
    catalog.find((item) => item.symbol === canonical)
  if (!selected)
    throw new Diagnostic({
      code: "UnknownSymbol",
      phase: "api",
      message: "Unknown public authoring or test symbol.",
      next: "Run lapel api --json and choose a symbols[].symbol.",
      expected: catalog.map((item) => item.symbol),
    })
  return { ...release, ...selected }
}
