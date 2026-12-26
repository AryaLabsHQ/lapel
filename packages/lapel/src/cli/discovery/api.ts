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
const browser = "lapel/browser"
const harness = "lapel/browser/testing"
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
  "lapel",
  "Extension.make",
  ["plan"],
  [],
  "Start from the resources yielded by the root Effect. Registration must be synchronous.",
  'Extension.make("Notes", { name: "Notes", version: "1.0.0", targets: [Chrome.Target(), Firefox.Target({ id: "notes@example.org" })] }, Shortcut)',
  [
    "Extension.at",
    "Extension.plan",
    "Chrome.Target",
    "Firefox.Target",
    "Browser.Command",
    "Browser.Popup",
  ],
  ["Duplicate resource ids or asynchronous registration fail planning."],
  ["Test.chrome"],
)
describe(
  "lapel",
  "Extension.at",
  ["plan"],
  [],
  "Resolve relative entries from a module URL when using the programmatic planner.",
  "Extension.at(extension, import.meta.url)",
  ["Extension.make"],
  ["Resolve relative paths from the extension module URL."],
)
describe(
  "lapel",
  "Extension.plan",
  ["plan"],
  [],
  "Resolve the reachable resources for each declared target before compiling a manifest.",
  "Extension.plan(extension)",
  ["Extension.make", "Chrome.compile", "Firefox.compile"],
  ["Declare each target once and use Extension.at for relative entries."],
)
describe(
  "lapel/chrome",
  "Chrome.Target",
  ["plan"],
  [],
  "Include Chrome in the extension’s targets. Omitting targets selects Chrome alone.",
  "Chrome.Target()",
  ["Firefox.Target", "Extension.make", "Chrome.compile"],
  ["An explicit targets list replaces the default."],
)
describe(
  "lapel/firefox",
  "Firefox.Target",
  ["plan"],
  [],
  "Include Firefox desktop in the extension’s targets with a stable add-on identifier.",
  'Firefox.Target({ id: "notes@example.org" })',
  ["Chrome.Target", "Extension.make", "Firefox.compile"],
  [
    "Declare the target before selecting it with --target firefox.",
    "Set dataCollection explicitly before creating a Firefox ZIP.",
  ],
)
describe(
  "lapel/chrome",
  "Chrome.compile",
  ["plan"],
  [],
  "Compile the Chrome view of an extension graph into a plan with an MV3 manifest.",
  "Effect.flatMap(Extension.plan(extension), Chrome.compile)",
  ["Extension.plan", "Chrome.Target"],
  ["The graph must include Chrome."],
)
describe(
  "lapel/firefox",
  "Firefox.compile",
  ["plan"],
  [],
  "Compile the Firefox desktop view of an extension graph into a plan with an MV3 manifest.",
  "Effect.flatMap(Extension.plan(extension), Firefox.compile)",
  ["Extension.plan", "Firefox.Target"],
  ["The graph must include Firefox."],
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
  "Register a declaration only on targets that support the capability. For an optional binding, the implementation receives undefined when the capability is unavailable.",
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
  "lapel",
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
  "lapel",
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
  ["Action.make", "Browser.Command", "Browser.ContextMenu"],
  [
    "The entry must default-export one implementation for every declared action.",
    "Actions cannot call siblings from another content script.",
  ],
  ["BrowserTest.action", "Test.chrome"],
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
    "A shortcut needs a default key combination. Ctrl and Alt cannot be combined.",
    "Chrome allows at most four suggested shortcuts per extension.",
  ],
  ["BrowserTest.shortcut"],
)
describe(
  browser,
  "Browser.ContextMenu",
  ["worker"],
  [...remote, "contextMenus"],
  "Dispatch a menu click to a content action with no payload. Chrome uses contextMenus and Firefox uses menus. To check dispatch, right-click a matching page, frame or selection in an isolated browser, choose the menu item and verify the action runs once.",
  'Browser.ContextMenu("copy-title", { title: "Copy title", contexts: ["page"] }, Page.Copy)',
  ["Browser.Command", "Browser.ContentScript"],
  ["Use a nonempty, unique list of page, frame or selection contexts."],
)
describe(
  browser,
  "Browser.Popup",
  popup,
  [],
  "Declare one toolbar popup. Export Panel.implement from its entry. Use Panel.commands(message, table, { onDefect }) to resolve popup bindings and map defects to messages.",
  'Browser.Popup("Panel", { entry: "./src/Panel.ts", title: "Notes" })',
  ["Browser.closePopup", "Browser.openShortcuts", "Browser.ContentScript"],
  [
    "Only one popup can own the toolbar action.",
    "The component and its commands must share a message schema.",
  ],
  ["Test.story", "Test.scene", "BrowserTest.popup", "Test.chrome"],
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
  ["BrowserTest.storage"],
)
describe(
  browser,
  "Browser.Clipboard.write",
  both,
  ["clipboardWrite"],
  "Write text from a focused, secure document.",
  "{ write: Browser.Clipboard.write }",
  ["Binding.make", "Browser.document"],
  ["An insecure or unfocused document cannot write to the clipboard."],
  ["BrowserTest.clipboard"],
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
  ["Test.chrome"],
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
  ["Test.chrome"],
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
  ["Only popup commands can open shortcut settings."],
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
  "lapel/testing",
  "Test.forTargets",
  ["test"],
  [],
  "Run a case only on the listed targets. Shared cases need no selection.",
  'Test.forTargets(["firefox"], Test.play("Panel/Copy", import.meta.url, play))',
  ["Test.story", "Test.scene", "Test.play", "Test.chrome"],
  ["Select at least one distinct target. Test.chrome fixtures only support Chrome."],
)
describe(
  "lapel/testing",
  "Test.story",
  ["test"],
  [],
  "Register a model and command test using Story from effect/ui/testing.",
  'Test.story("Panel/Copy", import.meta.url, story)',
  ["Test.scene", "Test.play"],
  ["Register a scoped Effect with a local source URL."],
)
describe(
  "lapel/testing",
  "Test.scene",
  ["test"],
  [],
  "Register a rendered view test using HtmlScene from effect/ui/html/testing.",
  'Test.scene("Panel/Copy", import.meta.url, scene)',
  ["Test.story", "Test.play"],
  ["Register a scoped Effect with a local source URL."],
)
describe(
  "lapel/testing",
  "Test.play",
  ["test"],
  [],
  "Register a mounted popup test using BrowserTest.popup.",
  'Test.play("Panel/Copy", import.meta.url, play)',
  ["Test.scene", "Test.chrome", "BrowserTest.popup"],
  ["Use the implementation returned by Panel.implement."],
)
describe(
  "lapel/testing",
  "Test.chrome",
  ["test"],
  [],
  "Register a local fixture and popup assertion for the isolated Chrome session.",
  'Test.chrome("Panel/Copy", import.meta.url, { html: "<h1>Notes</h1>", click: "button", expect: { selector: "output", text: "Notes" } })',
  ["Test.play"],
  ["The active development session must have loaded the current revision."],
)

catalog.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

export function api(symbol?: string) {
  const release = { package: name, version, effectVersion }
  if (symbol === undefined) return { ...release, symbols: catalog }
  const canonical = symbol.replace(/^Chrome(Test)?\./, "Browser$1.")
  const selected = catalog.find((item) => item.symbol === symbol || item.symbol === canonical)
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
