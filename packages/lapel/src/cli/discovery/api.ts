import { version as effectVersion } from "effect/package.json" with { type: "json" }
import { name, version } from "../../../package.json" with { type: "json" }
import type { Permission, WorkerPermission } from "../../capability.ts"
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
  readonly permissions: readonly (Permission | WorkerPermission)[]
  readonly description: string
  readonly example: string
  readonly testTools: readonly SymbolName[]
}

const content = ["content"] as const
const popup = ["popup"] as const
const both = ["content", "popup"] as const
const allHosts = ["content", "popup", "worker"] as const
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
    "Chrome.Overlay",
  ],
  ["An explicit targets list replaces the default."],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.Worker",
  ["worker"],
  [],
  "Declare one Chrome worker. Default-export Capture.implement({ actions, events, layer }) from its entry. List each handler’s bindings in uses. Share services with a Layer or supply top-level uses and a layer factory. A worker without actions can still implement a scoped setup Effect.",
  'Chrome.Worker("Capture", { entry: "./worker.ts", actions: { GetSource: Action.make({ from: [Panel, Reader], success: Schema.String, error: Schema.String }) } })',
  [
    "Action.make",
    "Chrome.sender",
    "Chrome.Navigation.beforeNavigate",
    "Chrome.Navigation.committed",
    "Chrome.Navigation.historyChanged",
    "Chrome.Tabs.removed",
    "Chrome.Debugger.detached",
    "Chrome.Debugger.event",
    "Chrome.ContentScript",
    "Chrome.Overlay",
    "Browser.Popup",
    "Browser.Storage.record",
    "Chrome.Target",
  ],
  [
    "List the registered popup or automatic script declarations in each action’s from array. Implement every action exactly once.",
    "Register listeners and acquire the worker layer synchronously. Fork continuing work in its scope.",
    "Use a nonempty reason for every API permission and host. Host patterns must end in /*.",
  ],
  [
    "Test.worker",
    "BrowserTest.worker",
    "BrowserTest.workerHost",
    "BrowserTest.action",
    "BrowserTest.Background",
    "BrowserTest.scenario",
    "BrowserTest.Extension",
  ],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.sender",
  ["worker"],
  [],
  "Bind the Chrome.Sender metadata supplied by Chrome for one worker action. After checking the caller and decoding the payload, Lapel runs the optional synchronous authorize predicate before run.",
  'Capture.implement({ actions: { GetSource: { uses: { sender: Chrome.sender }, authorize: sender => !sender.tab || sender.tab.incognito === false, run: ({ sender }) => sender.origin ? Effect.succeed(sender.origin) : Effect.fail("Missing origin") } } })',
  ["Chrome.Worker", "Action.make", "Chrome.context"],
  [
    "Sender is unavailable in events and layer setup. Treat tab and document fields as optional.",
    "Use sender metadata for policy. A caller’s payload cannot prove its identity.",
  ],
  ["BrowserTest.workerHost", "BrowserTest.worker", "BrowserTest.Page", "BrowserTest.Popup"],
)

const events = [
  [
    "Chrome.Navigation.beforeNavigate",
    ["webNavigation"],
    "Observe a pending navigation before Chrome commits the document.",
    "The destination has no committed documentId yet.",
    "uses: {}, run: (_, event) => Effect.logDebug(event.tabId)",
  ],
  [
    "Chrome.Navigation.committed",
    ["webNavigation"],
    "Identify the committed document by tabId and documentId.",
    "Filter frameId when only the top-level page should trigger work.",
    "uses: {}, run: (_, event) => Effect.logDebug(event.transitionType)",
  ],
  [
    "Chrome.Navigation.historyChanged",
    ["webNavigation"],
    "Observe History API changes within an existing document.",
    "A history update can reuse the same documentId.",
    'uses: { refresh: Reader.Refresh }, run: ({ refresh }, { tabId, documentId }) => refresh.at({ tabId, documentId })().pipe(Effect.catch(() => Effect.logDebug("Reader unavailable")))',
  ],
  [
    "Chrome.Tabs.removed",
    [],
    "Release per-tab state using tabId when a tab closes.",
    "Use isWindowClosing to distinguish a closing window.",
    "uses: {}, run: (_, event) => Effect.logDebug(event.tabId)",
  ],
  [
    "Chrome.Debugger.detached",
    ["debugger"],
    "Observe a debugger session ending with its source and reason.",
    "The debuggee may have a targetId or extensionId instead of a tabId.",
    "uses: {}, run: (_, event) => Effect.logDebug(event.reason)",
  ],
  [
    "Chrome.Debugger.event",
    ["debugger"],
    "Handle a debugger protocol event with its source, method and optional params.",
    "Validate params for the specific method before reading its fields.",
    "uses: {}, run: (_, event) => Effect.logDebug(event.method)",
  ],
] as const
for (const [symbol, permissions, description, error, handler] of events) {
  describe(
    "@lapeljs/core/chrome",
    symbol,
    ["worker"],
    permissions,
    `${description} Use this source in the worker’s events table.`,
    `Observer.implement({ events: { Observe: { source: ${symbol}, ${handler} } } })`,
    ["Chrome.Worker", "Chrome.ContentScript"],
    [
      ...permissions.map(
        (permission) => `Declare ${permission} with a reason in the worker’s permissions.`,
      ),
      error,
    ],
    ["Test.worker", "BrowserTest.workerHost"],
  )
}

describe(
  "@lapeljs/core/chrome",
  "Chrome.ContentScript",
  content,
  [],
  "Run page logic on matching Chrome pages. Default-export Reader.implement({ uses, run }) and return the declared action handlers from run, or null to disable them for this document. Without actions, a script can also implement a scoped Effect. Use Chrome.Overlay for Effect UI.",
  'Chrome.ContentScript("Reader", { entry: "./reader.ts", injection: "automatic", world: "isolated", matches: ["https://example.test/*"], runAt: "document_start", actions: { Refresh: Action.make({}) } })',
  [
    "Chrome.Worker",
    "Chrome.context",
    "Chrome.Overlay",
    "Browser.navigation",
    "Chrome.Navigation.historyChanged",
    "Action.make",
    "Browser.ContentScript",
  ],
  [
    "Use the isolated world, match patterns and a runAt of document_start, document_end or document_idle.",
    "Only a worker can call an automatic action. Pass tabId and exactly one of frameId or documentId to .at(target)(payload). This never injects a missing script or retries.",
  ],
  ["BrowserTest.scriptHost", "BrowserTest.workerHost", "BrowserTest.Page", "BrowserTest.scenario"],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.Overlay",
  content,
  [],
  "Mount Effect UI on matching Chrome pages in a scoped shadow root. Define commands with Overlay.commands and default-export Overlay.implement({ component, commands, mount }) from the entry. For a component factory, declare its bindings in uses.",
  'Chrome.Overlay("Overlay", { entry: "./overlay.ts", injection: "automatic", world: "isolated", matches: ["https://example.test/*"], runAt: "document_start" })',
  [
    "Chrome.ContentScript",
    "Chrome.context",
    "Browser.navigation",
    "Browser.document",
    "Chrome.Worker",
    "Browser.Popup",
  ],
  [
    'The shadow root is closed by default. Setting mount.mode to "open" lets page scripts inspect and modify its contents.',
    "Build commands with the same overlay declaration. Use Chrome.ContentScript for worker-addressable actions.",
    "Use a custom element name such as notes-overlay for mount.host and pass CSS text in mount.styles.",
  ],
  ["BrowserTest.scriptHost", "BrowserTest.Page", "BrowserTest.scenario"],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.context",
  content,
  [],
  "Read the current content script’s incognito flag and check active() before using the extension runtime after an await.",
  "Reader.implement({ uses: { context: Chrome.context }, run: ({ context }) => Effect.succeed(context.incognito ? null : { Refresh: () => Effect.sync(() => { if (context.active()) refreshPage() }) }) })",
  ["Chrome.ContentScript", "Chrome.Overlay", "Browser.navigation", "Chrome.sender"],
  [
    "An unavailable private browsing flag counts as private. A revoked automatic script closes its scope.",
  ],
  ["BrowserTest.scriptHost"],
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
  ["content", "worker"],
  [],
  "Declare the message codecs. Omitted payload and success are void. Omitted error is never. Worker actions also require a nonempty from array of allowed popup or automatic script declarations.",
  "Action.make({ success: Schema.String })",
  ["Browser.ContentScript", "Chrome.ContentScript", "Chrome.Worker", "Binding.make"],
  [
    "The input, success and error must match the declared codecs.",
    "Only worker actions accept from.",
  ],
  ["BrowserTest.action", "BrowserTest.worker", "BrowserTest.scenario"],
)
describe(
  name,
  "Binding.make",
  allHosts,
  [],
  "Compose named dependencies. Each caller must support the nested bindings and incurs their permissions.",
  'Binding.make("Copy", { uses: { write: Browser.Clipboard.write }, run: ({ write }, text: string) => write(text) })',
  ["Browser.Storage", "Browser.Clipboard.write", "Chrome.Worker"],
  ["A dependency cycle, duplicate binding id or incompatible host fails planning."],
  ["BrowserTest.popup", "BrowserTest.workerHost"],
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
  [
    "Browser.closePopup",
    "Browser.openShortcuts",
    "Browser.ContentScript",
    "Chrome.Worker",
    "Chrome.Overlay",
  ],
  [
    "Only one popup can own the toolbar action.",
    "The component and its commands must share a message schema.",
  ],
  ["Test.story", "Test.scene", "BrowserTest.popup", "Test.toolbar", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.Storage",
  allHosts,
  ["storage"],
  "Read and write versioned, schema-checked values. Only reachable reads and writes require storage.",
  'Browser.Storage("lastTitle", { version: 1, schema: Schema.String })',
  ["Binding.make", "Browser.Storage.record"],
  [
    "Use a positive integer version. Missing records and unsupported versions are typed StorageError failures.",
  ],
  ["BrowserTest.storage", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.Storage.record",
  allHosts,
  ["storage"],
  "Read existing local keys as a group. Each field is Present with a decoded value, Missing or Malformed. Write a patch to update just the supplied fields without a version wrapper.",
  'Browser.Storage.record("Preferences", { area: "local", fields: { enabled: Schema.Boolean, size: Schema.NumberFromString } })',
  ["Browser.Storage", "Binding.make", "Chrome.Worker"],
  [
    "Field names are the physical keys. Do not reuse a key in another record or versioned store.",
    "A failed browser read raises StorageError. Check each field’s _tag before using its value.",
  ],
  ["BrowserTest.storageRecord", "BrowserTest.Storage"],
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
  ["Browser.ContentScript", "Browser.document", "Chrome.Overlay"],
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
  ["Browser.ContentUI", "Browser.ContentScript", "Chrome.Overlay", "Browser.navigation"],
  ["A popup cannot bind the content document."],
  ["Test.toolbar", "BrowserTest.scenario"],
)
describe(
  browser,
  "Browser.navigation",
  content,
  [],
  "The urls stream emits the current URL and distinct changes. A scoped watch starts without an initial notification. Use intent to snapshot the old page, before to pause on an imminent same-document navigation or an observed URL change, and after to read the actual URL in a later browser task.",
  "Tracker.implement({ uses: { navigation: Browser.navigation }, run: ({ navigation }) => navigation.watch({ intent: snapshotPage, before: pauseReader, after: refreshPage }) })",
  [
    "Browser.document",
    "Chrome.context",
    "Chrome.ContentScript",
    "Chrome.Overlay",
    "Chrome.Navigation.committed",
  ],
  [
    "An intent can be speculative and have no follow-up. If navigation is cancelled, the after callback may receive the original URL.",
  ],
  ["BrowserTest.scriptHost"],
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
  "Supply the typed result of one content or worker action to a popup.",
  'BrowserTest.action(Page.Read, () => Effect.succeed("Title"))',
  ["BrowserTest.popup", "Action.make", "BrowserTest.worker"],
  [
    "A reply that fails schema validation raises TransportError. Worker actions only support the send transport failure.",
  ],
)
describe(
  harness,
  "BrowserTest.worker",
  ["test"],
  [],
  "Script a worker’s responses for direct calls or popup bindings. Use failNextSend, dropNextReply, delayNextReply or replyMalformed on one action. Pass a handler factory to recreate volatile state on restart().",
  'BrowserTest.worker(Capture, { GetSource: () => Effect.succeed("https://example.test") })',
  [
    "Chrome.Worker",
    "BrowserTest.action",
    "BrowserTest.popup",
    "BrowserTest.workerHost",
    "Test.worker",
  ],
  [
    "A failed send skips the handler. A lost reply can follow a completed write. Use expectCalls to check delivery.",
    "Use workerHost to exercise the real layer, authorization and event handlers.",
  ],
)
describe(
  harness,
  "BrowserTest.workerHost",
  ["test"],
  [],
  "Run the worker implementation with its own declaration against a test Chrome adapter. Yield setup in a scope, then call an action or trigger a fixture event.",
  "Effect.gen(function* () { const host = BrowserTest.workerHost(Capture, workerEntry); yield* host.setup; return yield* host.call(Capture.GetSource) })",
  ["Chrome.Worker", "BrowserTest.worker", "BrowserTest.scriptHost", "Test.worker"],
  [
    "Provide the required Chrome APIs before setup. Closing the test scope releases the worker’s listeners and services.",
  ],
)
describe(
  harness,
  "BrowserTest.scriptHost",
  ["test"],
  [],
  "Run an automatic script or overlay against a fixture document. Yield setup in a scope to exercise startup, shadow mounting and teardown.",
  'BrowserTest.scriptHost(Overlay, Overlay.implement({ component, commands, mount: { type: "shadow", host: "notes-overlay", root: "notes", styles: ["#notes { color: black }"] } }))',
  [
    "Chrome.ContentScript",
    "Chrome.Overlay",
    "Chrome.context",
    "Browser.navigation",
    "BrowserTest.workerHost",
  ],
  [
    "Use the matching automatic script declaration and implementation. Supply a document and a Chrome runtime for the fixture.",
  ],
)
describe(
  harness,
  "BrowserTest.storage",
  ["test"],
  [],
  "Set initial storage or simulate a failed write.",
  'BrowserTest.storage(LastTitle, { initial: "Title", failWrites: "WriteFailed" })',
  ["BrowserTest.popup", "Browser.Storage", "BrowserTest.storageRecord"],
  ["A fixture must use the same storage declaration as the popup."],
)
describe(
  harness,
  "BrowserTest.storageRecord",
  ["test"],
  [],
  "Seed a popup fixture with raw local fields, including malformed values, or simulate a failed read or write.",
  'BrowserTest.storageRecord(Preferences, { raw: { enabled: null, size: "12" } })',
  ["BrowserTest.popup", "Browser.Storage.record", "BrowserTest.storage"],
  ["Use the record’s encoded field values. Omit a key to test a missing field."],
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
  ["Test.story", "Test.scene", "Test.play", "Test.worker", "Test.toolbar", "Test.chrome"],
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
  "Test.worker",
  ["test"],
  [],
  "Register a scoped Effect in lapel.tests.ts under the worker or operation id. Run the local case with lapel test --id Capture/GetSource --layer worker.",
  'Test.worker("Capture/GetSource", import.meta.url, Effect.gen(function* () { const fixture = yield* BrowserTest.worker(Capture, { GetSource: () => Effect.succeed("https://example.test") }); yield* fixture.dropNextReply(Capture.GetSource); yield* Effect.flip(fixture.call(Capture.GetSource)); yield* fixture.expectCalls(Capture.GetSource, 1) }))',
  [
    "BrowserTest.worker",
    "BrowserTest.workerHost",
    "BrowserTest.scriptHost",
    "Test.forTargets",
    "BrowserTest.Background",
    "BrowserTest.scenario",
  ],
  [
    "The worker layer runs locally. For an installed case that covers this action, use lapel test --target chrome --id Capture/GetSource --layer browser in the offline container.",
  ],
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
    `BrowserTest.scenario("Source", {
  target: Reader,
  covers: [Capture.GetSource],
  source: import.meta.url,
  installation: { network: "offline", origins: ["https://example.test"] },
  uses: { page: BrowserTest.Page },
  run: ({ page }) => Effect.gen(function* () {
    const doc = yield* page.open({
      url: "https://example.test/article",
      html: "<article>Notes</article>",
      responses: [{ url: "https://example.test/items", json: [{ id: 1 }] }]
    })
    yield* doc.expectScript(Reader)
    yield* doc.expectAction(Reader, Capture.GetSource, { success: "https://example.test" })
  })
})`,
    "Open a local HTML fixture and select text, click or check elements. For offline Chrome installs, open and navigate require an exact URL on a declared origin. Supply distinct same-origin JSON responses for fixture GET requests. Pair expectScript with an outcome in that document.",
    "Navigation and upgrade invalidate document handles. Use open for the first page after installation or replacement. expectAction sends a separate worker request and checks an exact success or declared error. It cannot prove the script called the worker automatically.",
    ["Chrome.ContentScript", "Chrome.Worker", "BrowserTest.Extension"],
  ],
  [
    "BrowserTest.Extension",
    `BrowserTest.scenario("Upgrade", {
  target: Capture,
  covers: [Reader, Capture.GetSource],
  source: import.meta.url,
  installation: {
    network: "offline",
    origins: ["https://example.test"],
    previous: { sha256: reviewedSha256 }
  },
  uses: { extension: BrowserTest.Extension, storage: BrowserTest.Storage, page: BrowserTest.Page },
  run: ({ extension, storage, page }) => Effect.gen(function* () {
    yield* extension.installPrevious()
    yield* storage.seed({ preferences: { enabled: false } })
    const saved = yield* storage.checkpoint(["preferences"])
    yield* extension.upgrade()
    yield* extension.expectSameId()
    yield* storage.expectUnchanged(saved, { for: "250 millis" })
    yield* storage.expectRaw("preferences", ["enabled"], false)
    const doc = yield* page.open({ url: "https://example.test/article", html: "<article>Notes</article>" })
    yield* doc.expectScript(Reader)
    yield* doc.expectAction(Reader, Capture.GetSource, { success: "https://example.test" })
  })
})`,
    "Test a Chrome upgrade in a disposable Linux Docker container with --network none. Set reviewedSha256 to the trusted ZIP’s 64-digit lowercase hex digest and LAPEL_PREVIOUS_ZIP to its path on the runner. Call installPrevious first, replace the unpacked extension in place with upgrade, then check expectSameId. Omit previous and these steps for a fresh install.",
    "Both builds in this example need storage access. Only observations on the current build count toward verification. The driver checks a local replacement, outside the Chrome Web Store update process.",
    ["BrowserTest.Storage", "BrowserTest.Page", "BrowserTest.Background"],
  ],
  [
    "BrowserTest.Keyboard",
    "{ keyboard: BrowserTest.Keyboard }",
    "Press the shortcut assigned to a command in the isolated browser. Pass keys to require a specific assignment.",
    "The command must have an assigned shortcut and a private display.",
  ],
  [
    "BrowserTest.Menu",
    "{ menu: BrowserTest.Menu }",
    "Choose a declared context menu item on a page, selection or frame.",
    "Use a matching menu context and identify the frame with its CSS selector.",
  ],
  [
    "BrowserTest.Popup",
    "{ popup: BrowserTest.Popup }",
    "Open the toolbar popup, click a control, check text and close the popup. In an installed Chrome case, open a fixture page first. Use popup.expectAction(action, { payload, success }) for an exact reply or { payload, error } for a declared failure. A defect or lost reply fails either assertion.",
    "A direct action call sends a separate request. It cannot establish that a click sent the request. Close the popup before upgrading or terminating the worker.",
    ["BrowserTest.Extension", "BrowserTest.Page"],
  ],
  [
    "BrowserTest.Clipboard",
    "{ clipboard: BrowserTest.Clipboard }",
    "Check the isolated clipboard for exact text or a substring.",
    "A native clipboard check requires a private display and nonempty expected text.",
  ],
  [
    "BrowserTest.Storage",
    "{ storage: BrowserTest.Storage }",
    "Compare versioned values with expect or selected primitive fields with expectFields. In installed Chrome cases, seed raw JSON and use expectRaw(key, path, expected) for an exact match. Use [] for the whole value. A checkpoint requires every named key and returns a handle local to the case.",
    "expectUnchanged checks whole values and observed writes, with an optional wait of up to five seconds. A change reversed while the observer is detached during replacement can escape detection.",
    ["BrowserTest.Extension", "Browser.Storage.record"],
  ],
  [
    "BrowserTest.Background",
    "{ background: BrowserTest.Background }",
    "Check a forced restart. In an installed Chrome case, close any popup, call background.terminate(), trigger the worker with page.open, page.navigate or popup.open, then call background.expectRunning().",
    "Choose a trigger that actually wakes the worker. A successful action reply alone cannot prove a cold start or natural idle suspension.",
    ["BrowserTest.Extension", "Chrome.Worker"],
  ],
] as const
for (const [symbol, example, description, error, related = []] of services) {
  describe(
    harness,
    symbol,
    ["test"],
    [],
    description,
    example,
    ["BrowserTest.scenario", ...related],
    [error],
  )
}
describe(
  harness,
  "BrowserTest.scenario",
  ["test"],
  [],
  "Register a scoped Effect in lapel.tests.ts. For a standard scenario, target a command, context menu or popup. For a Chrome-only installation, target a worker, automatic script or popup. See BrowserTest.Page for a fresh install and BrowserTest.Extension for an upgrade.",
  'BrowserTest.scenario("CopyTitle", { target: Shortcut, source: import.meta.url, uses: { page: BrowserTest.Page, keyboard: BrowserTest.Keyboard, clipboard: BrowserTest.Clipboard }, run: ({ page, keyboard, clipboard }) => Effect.gen(function* () { yield* page.open({ html: "<title>Notes</title>" }); yield* keyboard.press(Shortcut); yield* clipboard.expectText("Notes") }) })',
  services.map(([symbol]) => symbol),
  [
    "Choose a unique name per target. Standard keyboard, menu and clipboard checks require an isolated display and cannot run in installation scenarios.",
    'Installed cases require installation: { network: "offline", origins: ["https://example.test"] } and a disposable Linux Docker container with --network none. Use exact origins without paths.',
    "Use covers: [Capture.GetSource] to select the case with lapel test --target chrome --id Capture/GetSource --layer browser. Verification requires an observed result on the current build for the target and every covered resource or action.",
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
