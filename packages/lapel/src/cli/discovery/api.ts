import { version as effectVersion } from "effect/package.json" with { type: "json" }
import { name, version } from "../../../package.json" with { type: "json" }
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
  readonly permissions: readonly chrome.runtime.ManifestPermission[]
  readonly description: string
  readonly example: string
  readonly testTools: readonly SymbolName[]
}

const content = ["content"] as const
const popup = ["popup"] as const
const both = ["content", "popup"] as const
const remote = ["activeTab", "scripting"] as const
const chrome = "lapel/chrome"
const harness = "lapel/chrome/testing"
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
  'Extension.make("Notes", { name: "Notes", version: "1.0.0" }, Shortcut)',
  ["Extension.at", "Chrome.Command", "Chrome.Popup"],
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
  "Action.make",
  content,
  [],
  "Declare the message codecs. Omitted payload and success are void. Omitted error is never.",
  "Action.make({ success: Schema.String })",
  ["Chrome.ContentScript", "Binding.make"],
  ["The input, success and error must match the declared codecs."],
  ["ChromeTest.action"],
)
describe(
  "lapel",
  "Binding.make",
  both,
  [],
  "Compose named dependencies. Each caller must support the nested bindings and incurs their permissions.",
  'Binding.make("Copy", { uses: { write: Chrome.Clipboard.write }, run: ({ write }, text: string) => write(text) })',
  ["Chrome.Storage", "Chrome.Clipboard.write"],
  ["A dependency cycle, duplicate binding id or incompatible host fails planning."],
  ["ChromeTest.popup"],
)
describe(
  chrome,
  "Chrome.ContentScript",
  content,
  remote,
  "Declare actions and export the complete Page.implement table from the entry. Only remote calls require injection permissions. Sibling calls are local.",
  'Chrome.ContentScript("Page", { entry: "./src/Page.ts", injection: "on-demand", world: "isolated", actions: { Read: Action.make({ success: Schema.String }), Copy: Action.make({}) } })',
  ["Action.make", "Chrome.Command", "Chrome.ContextMenu"],
  [
    "The entry must default-export one implementation for every declared action.",
    "Actions cannot call siblings from another content script.",
  ],
  ["ChromeTest.action", "Test.chrome"],
)
describe(
  chrome,
  "Chrome.Command",
  ["worker"],
  remote,
  "Dispatch a keyboard command to a content action with no payload. Bind the returned command’s shortcut in a popup to read the assigned keys. ChromeTest.shortcut only supplies that value. To check dispatch, focus a fixture page in isolated Chrome, press the assigned keys and verify the action runs once.",
  'Chrome.Command("copy", { description: "Copy title", shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" } }, Page.Copy)',
  ["Chrome.ContentScript", "Action.make", "Chrome.ContextMenu", "Chrome.openShortcuts"],
  [
    "The target must accept a void payload.",
    "A shortcut needs a default key combination. Ctrl and Alt cannot be combined.",
    "Chrome allows at most four suggested shortcuts per extension.",
  ],
  ["ChromeTest.shortcut"],
)
describe(
  chrome,
  "Chrome.ContextMenu",
  ["worker"],
  [...remote, "contextMenus"],
  "Dispatch a menu click to a content action with no payload. To check dispatch, right-click a matching page, frame or selection in isolated Chrome, choose the menu item and verify the action runs once.",
  'Chrome.ContextMenu("copy-title", { title: "Copy title", contexts: ["page"] }, Page.Copy)',
  ["Chrome.Command", "Chrome.ContentScript"],
  ["Use a nonempty, unique list of page, frame or selection contexts."],
)
describe(
  chrome,
  "Chrome.Popup",
  popup,
  [],
  "Declare one toolbar popup. Export Panel.implement from its entry. Use Panel.commands(message, table, { onDefect }) to resolve popup bindings and map defects to messages.",
  'Chrome.Popup("Panel", { entry: "./src/Panel.ts", title: "Notes" })',
  ["Chrome.closePopup", "Chrome.openShortcuts", "Chrome.ContentScript"],
  [
    "Only one popup can own the toolbar action.",
    "The component and its commands must share a message schema.",
  ],
  ["Test.story", "Test.scene", "ChromeTest.popup", "Test.chrome"],
)
describe(
  chrome,
  "Chrome.Storage",
  both,
  ["storage"],
  "Read and write versioned, schema-checked values. Only reachable reads and writes require storage.",
  'Chrome.Storage("lastTitle", { version: 1, schema: Schema.String })',
  ["Binding.make"],
  [
    "Use a positive integer version. Missing records and unsupported versions are typed StorageError failures.",
  ],
  ["ChromeTest.storage"],
)
describe(
  chrome,
  "Chrome.Clipboard.write",
  both,
  ["clipboardWrite"],
  "Write text from a focused, secure document.",
  "{ write: Chrome.Clipboard.write }",
  ["Binding.make", "Chrome.document"],
  ["An insecure or unfocused document cannot write to the clipboard."],
  ["ChromeTest.clipboard"],
)
describe(
  chrome,
  "Chrome.ContentUI",
  content,
  [],
  "Start a scoped UI session in the active document. Call ready after setup.",
  'Chrome.ContentUI("Notice", { uses: {}, run: (_, { ready }) => Effect.sync(ready).pipe(Effect.andThen(Effect.never)) })',
  ["Chrome.ContentScript", "Chrome.document"],
  ["Completing before ready is a defect."],
  ["Test.chrome"],
)
describe(
  chrome,
  "Chrome.document",
  content,
  [],
  "Access the current document from a content action or UI session.",
  "{ doc: Chrome.document }",
  ["Chrome.ContentUI", "Chrome.ContentScript"],
  ["A popup cannot bind the content document."],
  ["Test.chrome"],
)
describe(
  chrome,
  "Chrome.closePopup",
  popup,
  [],
  "Close the current extension popup.",
  "{ close: Chrome.closePopup }",
  ["Chrome.Popup"],
  ["Content actions cannot close the popup."],
  ["ChromeTest.popup"],
)
describe(
  chrome,
  "Chrome.openShortcuts",
  popup,
  [],
  "Open the Chrome keyboard shortcut manager.",
  "{ open: Chrome.openShortcuts }",
  ["Chrome.Popup", "Chrome.Command"],
  ["Only popup commands can open shortcut settings."],
  ["ChromeTest.popup"],
)
describe(
  harness,
  "ChromeTest.popup",
  ["test"],
  [],
  "Mount the popup implementation in a scoped HtmlPlay. Supply fixtures for each used browser capability.",
  'ChromeTest.popup(implementation, { bindings: [ChromeTest.action(Page.Read, () => Effect.succeed("Title"))] })',
  ["Chrome.Popup", "Test.play"],
  ["Missing, duplicate or unplanned fixtures produce FixtureError."],
)
describe(
  harness,
  "ChromeTest.action",
  ["test"],
  [],
  "Respond at the content endpoint with the action’s typed result.",
  'ChromeTest.action(Page.Read, () => Effect.succeed("Title"))',
  ["ChromeTest.popup", "Action.make"],
  ["A reply that fails schema validation raises TransportError."],
)
describe(
  harness,
  "ChromeTest.storage",
  ["test"],
  [],
  "Set initial storage or simulate a failed write.",
  'ChromeTest.storage(LastTitle, { initial: "Title", failWrites: "WriteFailed" })',
  ["ChromeTest.popup", "Chrome.Storage"],
  ["A fixture must use the same storage declaration as the popup."],
)
describe(
  harness,
  "ChromeTest.shortcut",
  ["test"],
  [],
  "Supply the shortcut assigned to a command.",
  'ChromeTest.shortcut(Shortcut, "Ctrl+Shift+Y")',
  ["ChromeTest.popup", "Chrome.Command"],
  ["A fixture must use the planned command’s shortcut binding."],
)
describe(
  harness,
  "ChromeTest.clipboard",
  ["test"],
  [],
  "Observe attempted and successful clipboard writes separately.",
  "ChromeTest.clipboard()",
  ["ChromeTest.popup", "Chrome.Clipboard.write"],
  ["Only register the fixture if a popup command uses the clipboard."],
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
  "Register a mounted popup test using ChromeTest.popup.",
  'Test.play("Panel/Copy", import.meta.url, play)',
  ["Test.scene", "Test.chrome", "ChromeTest.popup"],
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
  const selected = catalog.find((item) => item.symbol === symbol)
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
