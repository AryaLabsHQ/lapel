import { version as effectVersion } from "effect/package.json" with { type: "json" }
import { name, version } from "../../../package.json" with { type: "json" }
import { Diagnostic } from "../protocol.ts"

interface Entry {
  readonly symbol: string
  readonly module: string
  readonly hosts: readonly ("content" | "popup" | "worker" | "test" | "plan")[]
  readonly permissions: readonly chrome.runtime.ManifestPermission[]
  readonly description: string
  readonly example: string
  readonly testTools: readonly string[]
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
  symbol: string,
  hosts: Entry["hosts"],
  permissions: Entry["permissions"],
  description: string,
  example: string,
  testTools: readonly string[] = [],
) {
  catalog.push({ symbol, module, hosts, permissions, description, example, testTools })
}

describe(
  "lapel",
  "Extension.make",
  ["plan"],
  [],
  "Start from the resources yielded by the root Effect. Registration must be synchronous.",
  'Extension.make("Notes", { name: "Notes", version: "1.0.0" }, Shortcut)',
  ["Test.chrome"],
)
describe(
  "lapel",
  "Extension.at",
  ["plan"],
  [],
  "Resolve relative entries from a module URL when using the programmatic planner.",
  "Extension.at(extension, import.meta.url)",
)
describe(
  "lapel",
  "Action.make",
  content,
  [],
  "Declare the message codecs. Omitted payload and success are void. Omitted error is never.",
  "Action.make({ success: Schema.String })",
  ["ChromeTest.action"],
)
describe(
  "lapel",
  "Binding.make",
  both,
  [],
  "Compose named dependencies. Each caller must support the nested bindings and incurs their permissions.",
  'Binding.make("Copy", { uses: { write: Chrome.Clipboard.write }, run: ({ write }, text: string) => write(text) })',
  ["ChromeTest.popup"],
)
describe(
  chrome,
  "Chrome.ContentScript",
  content,
  remote,
  "Declare actions and export the complete Page.implement table from the entry. Only remote calls require injection permissions. Sibling calls are local.",
  'Chrome.ContentScript("Page", { entry: "./src/Page.ts", injection: "on-demand", world: "isolated", actions: { Read: Action.make({ success: Schema.String }) } })',
  ["ChromeTest.action", "Test.chrome"],
)
describe(
  chrome,
  "Chrome.Command",
  ["worker"],
  remote,
  "Dispatch a keyboard command to a content action with no payload.",
  'Chrome.Command("copy", { description: "Copy title" }, Page.Copy)',
  ["ChromeTest.shortcut", "Test.chrome"],
)
describe(
  chrome,
  "Chrome.ContextMenu",
  ["worker"],
  [...remote, "contextMenus"],
  "Dispatch a menu click on a matching context to a content action with no payload.",
  'Chrome.ContextMenu("copy-title", { title: "Copy title", contexts: ["page"] }, Page.Copy)',
  ["Test.chrome"],
)
describe(
  chrome,
  "Chrome.Popup",
  popup,
  [],
  "Declare one toolbar popup. Export Panel.implement from its entry. Panel.commands resolves each command’s bindings in the popup.",
  'Chrome.Popup("Panel", { entry: "./src/Panel.ts", title: "Notes" })',
  ["Test.story", "Test.scene", "ChromeTest.popup", "Test.chrome"],
)
describe(
  chrome,
  "Chrome.Storage",
  both,
  ["storage"],
  "Read and write versioned, schema-checked values. Only reachable reads and writes require storage.",
  'Chrome.Storage("lastTitle", { version: 1, schema: Schema.String })',
  ["ChromeTest.storage"],
)
describe(
  chrome,
  "Chrome.Clipboard.write",
  both,
  ["clipboardWrite"],
  "Write text from a focused, secure document.",
  "{ write: Chrome.Clipboard.write }",
  ["ChromeTest.clipboard"],
)
describe(
  chrome,
  "Chrome.ContentUI",
  content,
  [],
  "Start a scoped UI session in the active document. Call ready after setup.",
  'Chrome.ContentUI("Notice", { uses: {}, run: (_, { ready }) => Effect.sync(ready).pipe(Effect.andThen(Effect.never)) })',
  ["Test.chrome"],
)
describe(
  chrome,
  "Chrome.document",
  content,
  [],
  "Access the current document from a content action or UI session.",
  "{ doc: Chrome.document }",
  ["Test.chrome"],
)
describe(
  chrome,
  "Chrome.closePopup",
  popup,
  [],
  "Close the current extension popup.",
  "{ close: Chrome.closePopup }",
  ["ChromeTest.popup"],
)
describe(
  chrome,
  "Chrome.openShortcuts",
  popup,
  [],
  "Open the Chrome keyboard shortcut manager.",
  "{ open: Chrome.openShortcuts }",
  ["ChromeTest.popup"],
)
describe(
  harness,
  "ChromeTest.popup",
  ["test"],
  [],
  "Mount the popup implementation in a scoped HtmlPlay. Supply fixtures for each used browser capability.",
  'ChromeTest.popup(implementation, { bindings: [ChromeTest.action(Page.Read, () => Effect.succeed("Title"))] })',
)
describe(
  harness,
  "ChromeTest.action",
  ["test"],
  [],
  "Respond at the content endpoint with the action’s typed result.",
  'ChromeTest.action(Page.Read, () => Effect.succeed("Title"))',
)
describe(
  harness,
  "ChromeTest.storage",
  ["test"],
  [],
  "Set initial storage or simulate a failed write.",
  'ChromeTest.storage(LastTitle, { initial: "Title", failWrites: "WriteFailed" })',
)
describe(
  harness,
  "ChromeTest.shortcut",
  ["test"],
  [],
  "Supply the shortcut assigned to a command.",
  'ChromeTest.shortcut(Shortcut, "Ctrl+Shift+Y")',
)
describe(
  harness,
  "ChromeTest.clipboard",
  ["test"],
  [],
  "Observe attempted and successful clipboard writes separately.",
  "ChromeTest.clipboard()",
)
describe(
  "lapel/testing",
  "Test.story",
  ["test"],
  [],
  "Register a model and command test using Story from effect/ui/testing.",
  'Test.story("Panel/Copy", import.meta.url, story)',
)
describe(
  "lapel/testing",
  "Test.scene",
  ["test"],
  [],
  "Register a rendered view test using HtmlScene from effect/ui/html/testing.",
  'Test.scene("Panel/Copy", import.meta.url, scene)',
)
describe(
  "lapel/testing",
  "Test.play",
  ["test"],
  [],
  "Register a mounted popup test using ChromeTest.popup.",
  'Test.play("Panel/Copy", import.meta.url, play)',
)
describe(
  "lapel/testing",
  "Test.chrome",
  ["test"],
  [],
  "Register a local fixture and popup assertion for the isolated Chrome session.",
  'Test.chrome("Panel/Copy", import.meta.url, { html: "<h1>Notes</h1>", click: "button", expect: { selector: "output", text: "Notes" } })',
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
