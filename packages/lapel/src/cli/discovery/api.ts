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
  readonly methods?: readonly string[]
  readonly receiver?: "Browser.Popup" | "Chrome.Popup"
  readonly related: readonly SymbolName[]
  readonly commonErrors: readonly string[]
  readonly module: string
  readonly hosts: readonly ("content" | "popup" | "newtab" | "worker" | "test" | "plan")[]
  readonly permissions: readonly (Permission | WorkerPermission)[]
  readonly description: string
  readonly example: string
  readonly testTools: readonly SymbolName[]
}

const content = ["content"] as const
const popup = ["popup"] as const
const both = ["content", "popup", "newtab"] as const
const allHosts = ["content", "popup", "newtab", "worker"] as const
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
    ...(symbol.startsWith("Panel.") && {
      receiver: module === browser ? "Browser.Popup" : "Chrome.Popup",
    }),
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
    "Chrome.Popup",
    "Chrome.NewTab",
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
    "Chrome.Worker.action",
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
    "Chrome.Popup",
    "Browser.Storage.record",
    "Browser.Storage.persistent",
    "Panel.query",
    "Chrome.Target",
  ],
  [
    "List the registered popup, new tab or automatic script declarations in each action’s from array. Implement every action exactly once.",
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
  "Chrome.Permissions",
  ["plan"],
  [],
  "Declare Chrome permissions with a reason for each, without a worker. Yield it next to the extension’s other resources.",
  'Chrome.Permissions("Access", { permissions: { activeTab: "Granted since the first release" } })',
  ["Chrome.Worker", "Extension.make", "Chrome.Target"],
  [
    "Bindings add the permissions they need by themselves. Declare only what no binding uses.",
    "Chrome only. Host permissions still belong to the worker that uses them.",
  ],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.Worker.action",
  ["worker"],
  [],
  "Select a handler from an Effect service supplied by the worker layer. The worker checks the declared caller and payload before selecting the handler.",
  "Chrome.Worker.action(VisitLog, (log) => log.markSeen, { authorize: (sender) => sender.tab?.incognito === false })",
  ["Chrome.Worker", "Action.make", "Chrome.sender"],
  [
    "Provide the service in the worker layer. Select a function that accepts the declared payload and returns an Effect with the declared success and error types.",
  ],
  ["Test.worker", "BrowserTest.workerHost"],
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
  'Run page logic on matching Chrome pages. Default-export Reader.implement({ uses, run }) and return the declared action handlers from run, or null to disable them for this document. Without actions, a script can also implement a scoped Effect. Set world to "main" to run one scoped Effect in the page’s own world without bindings or messaging. Use Chrome.Overlay for Effect UI.',
  'Chrome.ContentScript("Reader", { entry: "./reader.ts", injection: "automatic", world: "isolated", matches: ["https://example.test/*"], runAt: "document_start", actions: { Refresh: Action.make({}) } })',
  [
    "Chrome.Worker",
    "Chrome.context",
    "Chrome.Overlay",
    "Activation.make",
    "Browser.navigation",
    "Chrome.Navigation.historyChanged",
    "Action.make",
    "Browser.ContentScript",
  ],
  [
    "Supply a world, match patterns and a runAt of document_start, document_end or document_idle.",
    "Patterns such as <all_urls>, *://*/* or file:///* need a broadAccess reason. A reason without a broad pattern is an error.",
    "A main-world script shares its globals with the page. It cannot declare actions or uses and needs Chrome 111.",
    "Only a worker can call an automatic action. Pass tabId and exactly one of frameId or documentId to .at(target)(payload). This never injects a missing script or retries.",
  ],
  ["BrowserTest.scriptHost", "BrowserTest.workerHost", "BrowserTest.Page", "BrowserTest.scenario"],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.Overlay",
  content,
  [],
  "Mount Effect UI on matching Chrome pages in a scoped shadow root. Define commands with Overlay.commands and default-export Overlay.implement({ component, commands, mount }) from the entry. For a component factory, declare its bindings in uses. Add prepare to return the component’s props before mounting, or null to leave the page alone.",
  'Chrome.Overlay("Overlay", { entry: "./overlay.ts", injection: "automatic", world: "isolated", matches: ["https://example.test/*"], runAt: "document_start" })',
  [
    "Chrome.ContentScript",
    "Chrome.context",
    "Activation.make",
    "Browser.navigation",
    "Browser.document",
    "Chrome.Worker",
    "Browser.Popup",
  ],
  [
    'The shadow root is closed by default. Setting mount.mode to "open" lets page scripts inspect and modify its contents.',
    "Build commands with the same overlay declaration. Use Chrome.ContentScript for worker-addressable actions.",
    "Use a custom element name such as notes-overlay for mount.host and pass CSS text in mount.styles.",
    'Set mount.placement to "page" to show the overlay in place of the page. Closing it or a broken view restores the original content.',
    "Lapel resets the host element with inline styles that override :host rules. Style the mount root instead.",
  ],
  ["BrowserTest.scriptHost", "BrowserTest.Page", "BrowserTest.Network", "BrowserTest.scenario"],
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
  "@lapeljs/core/chrome/activation",
  "Activation.make",
  content,
  [],
  "Decide when an automatic isolated script or overlay runs. Default-export the activation from its own small entry and name that entry in the script’s activation field. Call start to run the full script in this document, or close when the page can never use it.",
  "Activation.make(({ close, start }) => Effect.sync(() => (/json/i.test(document.contentType) ? start() : close())))",
  ["Chrome.ContentScript", "Chrome.Overlay", "Chrome.activated", "Chrome.context"],
  [
    "Import @lapeljs/core/chrome/activation directly. The build rejects an activation that imports a resource declaration or @lapeljs/core/chrome.",
    "Setup is synchronous. Register listeners inside it, check event.isTrusted and active() in each one and remove them with a finalizer.",
    "Only the first start counts. Closing is final and also closes a running full script.",
    "Set load to inline to need no permission. A worker load needs a Chrome.Worker with scripting and a host for every match, and starts the full script asynchronously.",
  ],
  ["BrowserTest.scriptHost", "BrowserTest.activated"],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.activated",
  content,
  [],
  "Read what the script’s activation passed to start. The two entries can have separate copies of a module, so pass shared state through start.",
  "Reader.implement({ uses: { keys: Chrome.activated(Keys) }, run: ({ keys }) => Effect.sync(() => { keys.follow(() => refreshPage()) }).pipe(Effect.as({ Refresh: () => Effect.void })) })",
  ["Activation.make", "Chrome.ContentScript", "Chrome.Overlay", "Chrome.context"],
  ["Pass the activation that this script declares. Planning rejects any other."],
  ["BrowserTest.scriptHost", "BrowserTest.activated"],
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
  'Dispatch a menu click to a content action with no payload. Chrome and Safari use contextMenus and Firefox uses menus. To check dispatch, right-click a matching page, frame or selection in an isolated browser, choose the menu item and verify the action runs once. The action runs in the clicked frame unless frame is "top".',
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
  "Declare a shared toolbar popup. Use Chrome.Popup when you need worker queries or mutations. Default-export Panel.implement with Panel.commands(message, table, { onDefect }) for Effect UI, or Panel.mount(root => setup) for a custom tree managed by a scoped Effect.",
  'Browser.Popup("Panel", { entry: "./src/Panel.ts", title: "Notes" })',
  [
    "Panel.commands",
    "Panel.command",
    "Chrome.Popup",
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
  [
    "Test.story",
    "Test.scene",
    "BrowserTest.popup",
    "Test.toolbar",
    "BrowserTest.scenario",
    "BrowserTest.Popup",
  ],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.Popup",
  popup,
  [],
  "Declare a toolbar popup with the Browser.Popup methods plus Panel.query and Panel.mutation for Chrome.Worker actions. Use Browser.Popup for a popup that only needs commands to keep the worker query cache out of its bundle.",
  'Chrome.Popup("Panel", { entry: "./src/Panel.ts", title: "Notes" })',
  [
    "Browser.Popup",
    "Chrome.Worker",
    "Panel.commands",
    "Panel.command",
    "Panel.query",
    "Panel.mutation",
  ],
  [
    "Choose a single popup declaration. List it in each worker action’s from array and reuse it when defining queries, commands and the implementation.",
  ],
  ["BrowserTest.worker", "BrowserTest.popup", "BrowserTest.Popup"],
)
describe(
  "@lapeljs/core/chrome",
  "Chrome.NewTab",
  ["newtab"],
  [],
  "Replace Chrome’s new tab page. The page has the same commands, command, query, mutation, mount and implement methods as Chrome.Popup. An extension with only a new tab has no action, popup or background worker in the manifest.",
  'Chrome.NewTab("NewTab", { title: "New Tab", entry: "./new-tab.ts", styles: ["./new-tab.css"], description: "Notes on every new tab", html: { lang: "en", class: "dark" } })',
  [
    "Chrome.Popup",
    "Panel.commands",
    "Browser.Storage.record",
    "Browser.Storage.collection",
    "Chrome.Worker",
    "Chrome.Target",
  ],
  [
    "An extension can declare one new tab. Firefox and Safari targets reject it.",
    "List the new tab in a worker action’s from array before binding that action.",
    "A stylesheet can use a root-relative url() for a file in public/. A missing file fails the build.",
  ],
  ["BrowserTest.newTab", "BrowserTest.NewTab", "BrowserTest.scenario", "Test.play"],
)
describe(
  browser,
  "Panel.commands",
  popup,
  [],
  "Call commands on a Browser.Popup or Chrome.Popup. Pass the returned table to Panel.implement and dispatch Commands.Read.make() from the component. Each entry can declare its own uses, args and run or use Panel.command. Add subscriptions: { Name: { uses, stream } } to the options and list Commands.Name in the component’s subscriptions to follow a bound stream. Set automatic: true on a command the page runs without input. Add services: { Name: Document.editor } so a mount can yield* Commands.Name. Pass prepare: [Settings.read, Note.session] to Panel.implement to begin that work while the page’s script loads.",
  `Panel.commands(Message, {
  Read: Panel.command(Page.Read, {
    onSuccess: title => Message.Loaded({ title }),
    onFailure: () => Message.Failed()
  })
}, { onDefect: () => Message.Failed() })`,
  ["Browser.Popup", "Chrome.Popup", "Panel.command", "Panel.query", "Panel.mutation"],
  [
    "Use the same popup declaration and message schema for the component and its commands.",
    "prepare accepts only storage reads, preferences and document sessions that the page’s commands or subscriptions use.",
  ],
  ["BrowserTest.popup", "BrowserTest.Popup"],
)
describe(
  browser,
  "Panel.command",
  popup,
  [],
  "In the command table of a Browser.Popup or Chrome.Popup, map one content or worker action to UI messages. Both callbacks receive the original decoded arguments after the result or error. Use mode to choose concurrent, switch or queue.",
  `Panel.command(Page.Read, {
  onSuccess: title => Message.Loaded({ title }),
  onFailure: () => Message.Failed()
})`,
  ["Browser.Popup", "Chrome.Popup", "Panel.commands", "Action.make", "Panel.mutation"],
  [
    "Use a struct or void payload. Handle transport errors and action defects alongside declared errors. Worker actions must allow this popup in from.",
  ],
  ["BrowserTest.action", "BrowserTest.popup", "BrowserTest.Popup"],
)
describe(
  "@lapeljs/core/chrome",
  "Panel.query",
  popup,
  [],
  "Bind a read-only worker action on a Chrome.Popup. Add the resulting Enabled service to Panel.commands using queries: [Enabled]. Watch it in the component’s queries with { query: Enabled, args: () => ({}) }. Dispatch Enabled.refresh() for an explicit refresh.",
  'Panel.query("Enabled", Settings.GetEnabled, { poll: { initial: "2 seconds", max: "30 seconds" } })',
  ["Chrome.Popup", "Panel.commands", "Panel.mutation", "Chrome.Worker"],
  [
    "Allow this popup in the worker action’s from list. Query and command names must be distinct. Use redact: true to wrap successful values in Redacted.",
    'Polling backs off on failure or when healthy returns false. Local polling continues offline while visible. Set poll.offline to "pause" for reads that require a connection.',
    'To prove this query, include Enabled in covers and check an exact change around yield* popup.button("Refresh").press("Enter", { command: Enabled }). A save that invalidates Enabled proves only the save.',
  ],
  ["BrowserTest.worker", "BrowserTest.popup", "BrowserTest.Popup"],
)
describe(
  "@lapeljs/core/chrome",
  "Panel.mutation",
  popup,
  [],
  "In a Chrome.Popup command table, dispatch Commands.Save.make({ enabled: true }) to write once and refresh the listed queries before delivering the result message. Set afterRefetch to bound the wait.",
  `Panel.commands(Message, {
  Save: Panel.mutation(Settings.SetEnabled, {
    invalidates: [Enabled],
    onSuccess: () => Message.Ready(),
    onFailure: () => Message.Failed()
  })
}, { queries: [Enabled], onDefect: () => Message.Failed() })`,
  ["Chrome.Popup", "Panel.commands", "Panel.command", "Panel.query"],
  [
    "List every invalidated query in this table’s queries option. A lost reply can follow a successful write. Check the resulting state before deciding whether to retry.",
  ],
  ["BrowserTest.worker", "BrowserTest.popup", "BrowserTest.Popup"],
)
describe(
  browser,
  "Browser.ComputeWorker",
  ["popup", "newtab"],
  [],
  "Run CPU-heavy local work in a dedicated worker with typed actions. Default-export Highlighter.implement({ highlight: ({ code }) => Effect.sync(() => spans(code)) }) from its entry and bind Highlighter.highlight in a popup or new tab. The first call starts the worker and closing the page stops it. It needs no permission. This is not the extension’s service worker.",
  'Browser.ComputeWorker("Highlighter", { entry: "./src/highlighter.ts", actions: { highlight: Action.make({ payload: Schema.Struct({ code: Schema.String }), success: Schema.Array(Schema.Int) }) } })',
  ["Action.make", "Browser.lazy", "Chrome.NewTab", "Browser.Popup", "Browser.whenSupported"],
  [
    "Chrome and Firefox only. Guard an action with Browser.whenSupported(Browser.Capability.computeWorker, Highlighter.highlight) when the extension also targets Safari.",
    "A content script can’t start one, because it runs on the website’s origin.",
    "Handlers receive only the decoded payload. Pass the data they need, since they have no document, storage or bindings.",
    "A crash fails the calls in progress with TransportError and Lapel never repeats them. Interruption can’t stop synchronous code that has already started.",
  ],
  ["BrowserTest.action", "BrowserTest.popup", "BrowserTest.newTab"],
)
describe(
  browser,
  "Browser.lazy",
  ["popup", "newtab"],
  [],
  "Load a feature’s module when an Effect first needs it. Set lazyModules: true on the popup or new tab to package its dynamic imports as separate files. Pass the command’s resolved bindings to the module. Use Component.lazy from effect/ui for a view.",
  'Browser.lazy("Backup", () => import("./backup.ts"))',
  ["Browser.Popup", "Chrome.Popup", "Chrome.NewTab", "Panel.commands", "Browser.ComputeWorker"],
  [
    "Without lazyModules: true, the module stays in the page’s startup script.",
    "A static import of the same module fails the build with LAPEL_LAZY_MODULE. Type-only imports are fine.",
    "Import a local or installed module. A remote URL fails the build.",
    "Safari builds keep every module in the page’s script.",
  ],
  ["BrowserTest.popup", "BrowserTest.newTab"],
)
describe(
  browser,
  "Browser.Storage",
  allHosts,
  ["storage"],
  'Read, write, remove and follow versioned, schema-checked values. Only reachable operations require storage. Set area to "sync" to use Chrome sync storage. The default is local.',
  'Browser.Storage("lastTitle", { version: 1, schema: Schema.String })',
  [
    "Binding.make",
    "Browser.Storage.record",
    "Browser.Storage.collection",
    "Browser.Storage.persistent",
  ],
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
  "Read existing local or sync keys as a group. Each field is Present with a decoded value, Missing or Malformed. Write a patch to update just the supplied fields without a version wrapper. Bind changes for a scoped stream of the fields that changed.",
  'Browser.Storage.record("Preferences", { area: "local", fields: { enabled: Schema.Boolean, size: Schema.NumberFromString } })',
  [
    "Browser.Storage",
    "Browser.Storage.collection",
    "Browser.Storage.persistent",
    "Binding.make",
    "Chrome.Worker",
  ],
  [
    "Field names are the physical keys. Do not reuse a key in another declaration of the same area.",
    "A failed browser read raises StorageError. Check each field’s _tag before using its value.",
  ],
  ["BrowserTest.storageRecord", "BrowserTest.Storage"],
)
describe(
  browser,
  "Browser.Storage.collection",
  allHosts,
  ["storage"],
  "Store one schema-checked value for each key chosen at run time. The prefix keeps the collection’s keys apart from other data in the same area. Bind read, write, remove, entries or changes.",
  'Browser.Storage.collection("Expansion", { area: "local", prefix: "expansion:", schema: Schema.Struct({ open: Schema.Boolean }) })',
  ["Browser.Storage.record", "Browser.Storage", "Binding.make", "Chrome.NewTab"],
  [
    "A prefix cannot overlap another collection’s prefix or a declared key in the same area.",
    "entries reads the whole storage area before selecting the prefix. Read a single key when you know it.",
    "Check each value’s _tag. Changes report a removed key as Missing.",
  ],
  ["BrowserTest.storageCollection", "BrowserTest.Storage"],
)
describe(
  browser,
  "Browser.Storage.preferences",
  both,
  ["storage"],
  "Edit a record’s fields as preferences with defaults. Bind session in a page’s commands and subscriptions: edit(patch) sends only those fields before returning, states follows this page and every other one, and retry() writes refused fields again. Bind read for one snapshot on any host. Use State in a component’s model.",
  "Browser.Storage.preferences(Preferences, { defaults: { enabled: false, size: 14 } })",
  ["Browser.Storage.record", "Browser.Storage.document", "Panel.commands"],
  [
    "Run edit from a command in the default concurrent mode. A queued or switched command can start too late for a closing popup.",
    "Show unsaved edits and failure. Its limit is Space, ItemSize, ItemCount or WriteRate when the browser named one. Lapel never retries by itself.",
  ],
  ["BrowserTest.storageRecord", "BrowserTest.popup"],
)
describe(
  browser,
  "Browser.Storage.document",
  ["popup", "newtab"],
  ["storage"],
  "Edit one field of a local record as a document whose unsaved edits survive closing the page. Bind session for open, retry and resolve. Give editor to the mount through the command table’s services option. It attaches the editor and returns edit. Two pages with different edits end in Conflict, never in a silent overwrite.",
  'Browser.Storage.document(Preferences, "size", { recovery: "draft:" })',
  ["Browser.Storage.record", "Browser.Storage.preferences", "Panel.commands", "Chrome.NewTab"],
  [
    "Extension pages and the local area only. A content script’s localStorage belongs to the website.",
    "Create the editor before attach, which can call replace at once. Pass the content the editor was opened with.",
    "When recoverable is false, the latest edit is lost if the page closes before it’s saved.",
  ],
  ["BrowserTest.documentRecovery", "BrowserTest.newTab", "BrowserTest.Browser"],
)
describe(
  browser,
  "Browser.Storage.persistent",
  ["worker"],
  ["storage"],
  "Create one cell in a worker layer using resolved Preferences.read and Preferences.write bindings. current() is synchronous. Yield restore before editing, then call change(patch) and yield save(). To publish a patch only after a successful write, yield save(patch).",
  `({ read, write }: {
  read: Effect.Success<typeof Preferences.read>
  write: Effect.Success<typeof Preferences.write>
}) => Browser.Storage.persistent({
  cold: { enabled: false },
  read: read().pipe(Effect.map(({ enabled }) => ({
    enabled: enabled._tag === "Present" && enabled.value
  }))),
  write: snapshot => write(snapshot)
})`,
  ["Browser.Storage.record", "Browser.Storage", "Chrome.Worker"],
  [
    "Before restore succeeds, change ignores edits and save returns false. Inspect committed(), dirty() and saveFailed() after a failed write.",
    "Storage permission comes from the supplied bindings. Use a single writer and opt into retryIdempotentWrite only for safe replacements with a finite retry policy.",
  ],
  ["Test.worker", "BrowserTest.workerHost", "BrowserTest.Storage", "BrowserTest.Background"],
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
  "BrowserTest.newTab",
  ["test"],
  [],
  "Mount the new tab implementation in a scoped HtmlPlay with the same bindings option and result as BrowserTest.popup.",
  "BrowserTest.newTab(newTabEntry, { bindings: [BrowserTest.storageRecord(Preferences)] })",
  ["Chrome.NewTab", "BrowserTest.popup", "BrowserTest.storageRecord", "Test.play"],
  ["Pass the default export of the new tab entry. A popup implementation is rejected."],
)
describe(
  harness,
  "BrowserTest.overlay",
  ["test"],
  [],
  "Run an overlay’s own prepare, commands and subscriptions with simulated bindings. mounted is false when prepare declined the page. Use play for its UI, unmount to leave the page and active to check that nothing still listens.",
  "BrowserTest.overlay(overlayEntry, { bindings: [BrowserTest.storageRecord(Preferences)] })",
  ["Chrome.Overlay", "BrowserTest.document", "BrowserTest.storageRecord", "Test.play"],
  [
    "Pass the default export of the overlay entry. Await mounted before reading play.root.",
    "Navigation has no fixture. Test an overlay that uses it in a browser scenario.",
  ],
)
describe(
  harness,
  "BrowserTest.document",
  ["test"],
  [],
  "Supply Browser.document to an overlay from the test’s own DOM.",
  "BrowserTest.document(globalThis.document)",
  ["BrowserTest.overlay"],
  ["Lapel includes no DOM. Bring one, such as linkedom or happy-dom."],
)
describe(
  harness,
  "BrowserTest.activated",
  ["test"],
  [],
  "Supply what an overlay’s activation passes to start. The activation itself does not run.",
  "BrowserTest.activated(Keys, { follow: () => {} })",
  ["Chrome.activated", "Activation.make", "BrowserTest.overlay", "BrowserTest.scriptHost"],
  ["Use BrowserTest.scriptHost to run the activation and then the full script."],
)
describe(
  harness,
  "BrowserTest.documentRecovery",
  ["test"],
  [],
  "Simulate the recovery copies of a storage document. app.document(Note) then acts as the page’s editor with attach, reads copies, leaves one as a closed page would and hides or shows the page.",
  'BrowserTest.documentRecovery(Browser.Storage.document(Preferences, "size"))',
  ["Browser.Storage.document", "BrowserTest.storageRecord", "BrowserTest.newTab"],
  ["Add it next to the record’s own fixture. Advance the test clock to reach a save."],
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
    "Activation.make",
    "BrowserTest.workerHost",
  ],
  [
    "Use the matching automatic script declaration and implementation. Supply a document and a Chrome runtime for the fixture.",
    "Pass the script’s activation as the third argument when it declares one. The full script then waits for start.",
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
  "Seed a page fixture with raw fields, including malformed values, or simulate a failed read or write. Use app.storage.changeRecord to simulate a change made by another page.",
  'BrowserTest.storageRecord(Preferences, { raw: { enabled: null, size: "12" } })',
  ["BrowserTest.popup", "Browser.Storage.record", "BrowserTest.storage"],
  ["Use the record’s encoded field values. Omit a key to test a missing field."],
)
describe(
  harness,
  "BrowserTest.storageCollection",
  ["test"],
  [],
  "Seed a page fixture with raw collection values or simulate a failed read or write. Use app.storage.changeCollection to simulate a change made by another page.",
  "BrowserTest.storageCollection(Expansion, { raw: { intro: { open: true } } })",
  ["Browser.Storage.collection", "BrowserTest.newTab", "BrowserTest.storageRecord"],
  ["Use keys without the prefix and encoded values."],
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
  ["Test.story", "Test.play", "Test.expectChecked"],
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
    "The worker layer runs locally. For an installed case that covers this action, use bun lapel test --target chrome --id Capture/GetSource --layer browser --offline --json.",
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

describe(
  "@lapeljs/core/testing",
  "Test.Benchmark.make",
  ["test"],
  [],
  "Default-export startup scenarios from lapel.benchmarks.ts and run bun lapel benchmark --json. Chrome opens the production build in disposable profiles. Limit an increase over --compare with regression, in percent.",
  'Test.Benchmark.make({ scenarios: [Test.Benchmark.newTab("Notes", NewTab, { ready: [{ selector: "textarea", editable: true, focused: true }] })], regression: { warm: 20, startup: 5 } })',
  ["Test.Benchmark.newTab", "Test.Benchmark.popup", "Test.Benchmark.content"],
  [
    "Scenario names are unique and follow resource ID rules. Times depend on the machine, so use startup size budgets in CI and compare builds for time.",
  ],
)
describe(
  "@lapeljs/core/testing",
  "Test.Benchmark.newTab",
  ["test"],
  [],
  "Measure from the new tab's navigation until every ready condition holds at once. Raw storage values replace what is stored before each open.",
  'Test.Benchmark.newTab("LongNote", NewTab, { storage: { local: { note: "Draft" } }, milestones: { shell: [{ selector: "main" }] }, ready: [{ selector: "textarea", editable: true, focused: true }], budget: { startup: { gzip: 250_000 } } })',
  ["Test.Benchmark.make", "Chrome.NewTab"],
  ["State checks look at the first match. Use atLeast to require a number of matches."],
)
describe(
  "@lapeljs/core/testing",
  "Test.Benchmark.popup",
  ["test"],
  [],
  "Open the toolbar popup over a fixture page and measure until someone can use it. The toolbar click itself is outside the measurement.",
  'Test.Benchmark.popup("CopyPage", Panel, { page: { html: "<h1>Notes</h1>" }, ready: [{ selector: "button", enabled: true }] })',
  ["Test.Benchmark.make", "Browser.Popup"],
  ["An attached button can still be disabled. Check enabled: true."],
)
describe(
  "@lapeljs/core/testing",
  "Test.Benchmark.content",
  ["test"],
  [],
  "Open a fixture page that an automatic content script or overlay matches. Name an overlay's host element in within to look inside its shadow root, open or closed.",
  'Test.Benchmark.content("Reader", Reader, { page: { url: "https://example.test/article", html: "<h1>Notes</h1>" }, ready: [{ selector: "nav", within: "reader-panel" }] })',
  ["Test.Benchmark.make", "Chrome.ContentScript", "Chrome.Overlay"],
  ["The page needs a url that the script's matches accept. No request leaves the browser."],
)

describe(
  "@lapeljs/core/testing",
  "Test.expectChecked",
  ["test"],
  [],
  "Filter an Effect UI testing Locator by the rendered checked property. Pass the resulting locator to scene.expect(...).toExist().",
  'Test.expectChecked(Locator.attr("id", "enabled"), false)',
  ["Test.scene", "Test.play", "BrowserTest.Popup"],
  [
    "Import Locator from effect/ui/testing. An absent property does not match false. For installed controls, call expectChecked on the locator itself.",
  ],
)
describe(
  "@lapeljs/core/testing",
  "Test.Fixture.compose",
  ["test"],
  [],
  "Combine offline setup fragments. Pass fixture.installation to the scenario and yield* fixture.setup(api) once at the start. Supply extension, network and storage only as needed. Setup installs a previous package when declared, sets service routes, then seeds raw storage. The scenario controls when to upgrade.",
  `Test.Fixture.compose(
  { origins: ["https://example.test"], storage: { enabled: false } },
  { services: [{ method: "GET", url: "https://example.test/status", json: { ready: true } }] }
)`,
  [
    "Test.Fixture.Network",
    "BrowserTest.Network",
    "BrowserTest.Storage",
    "BrowserTest.Extension",
    "BrowserTest.Popup",
    "BrowserTest.scenario",
  ],
  [
    "Declare every service origin. Duplicate storage keys, method and URL pairs, or previous packages are errors. Use network.service during a run to replace a route.",
  ],
)
describe(
  "@lapeljs/core/testing",
  "Test.Fixture.Network",
  ["test"],
  [],
  "Request the same installed service as BrowserTest.Network. Pass network to a composed fixture’s setup.",
  "{ network: Test.Fixture.Network }",
  ["Test.Fixture.compose", "BrowserTest.Network"],
  ["Only offline Chrome scenarios support service routes."],
)

describe(
  "@lapeljs/core/testing",
  "Test.Fixture.Faults",
  ["test"],
  [],
  "Request BrowserTest.Faults in the scenario's uses. Arm a fault, trigger the action, then confirm it with expectInjected().",
  "{ faults: Test.Fixture.Faults }",
  ["BrowserTest.Faults", "BrowserTest.Storage", "Test.Fixture.Clock"],
  [
    "Use an offline Chrome installation. Confirm a lost reply against storage before repeating a write.",
  ],
)
describe(
  "@lapeljs/core/testing",
  "Test.Fixture.Clock",
  ["test"],
  [],
  "Request BrowserTest.Clock in the scenario's uses to control worker timers.",
  "{ clock: Test.Fixture.Clock }",
  ["BrowserTest.Clock", "Test.Fixture.Faults"],
  ["Use an offline Chrome installation. The page clock is independent."],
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
      viewport: { width: 800, height: 480 },
      media: { reducedMotion: "reduce" },
      responses: [{ url: "https://example.test/items", json: [{ id: 1 }] }]
    })
    yield* doc.expectScript(Reader)
    yield* doc.expectAction(Reader, Capture.GetSource, { success: "https://example.test" })
    const next = yield* doc.history({ kind: "pushState", url: "https://example.test/next" })
    yield* next.permission({ name: "notifications", state: "denied" })
    yield* next.fetch("https://example.test/items")
  })
})`,
    "Open local HTML. Offline Chrome requires exact URLs on declared origins. Supply same-origin GET responses, viewport, media, time or a decoy tab on open. Use the returned doc for controls and doc.overlay(hostSelector) for a closed shadow root. See BrowserTest.Network for an overlay example. Pair expectScript with an outcome in that document.",
    "Use open after installation or replacement. Use the new handle returned by navigate or doc.history after navigation. expectActive requires visibility of the tab URL. permission changes the HTTPS fixture origin’s notification permission. expectAction sends a separate worker request and checks an exact success or declared error. It cannot prove the script called the worker automatically.",
    [
      "Chrome.ContentScript",
      "Chrome.Overlay",
      "Chrome.Worker",
      "BrowserTest.Extension",
      "BrowserTest.Network",
      "BrowserTest.Popup",
    ],
  ],
  [
    "BrowserTest.Network",
    `BrowserTest.scenario("OverlayStatus", {
  target: Overlay,
  covers: [commands.Start],
  source: import.meta.url,
  installation: { network: "offline", origins: ["https://example.test"] },
  uses: { page: BrowserTest.Page, network: BrowserTest.Network },
  run: ({ page, network }) => Effect.gen(function* () {
    yield* network.service({ method: "GET", url: "https://example.test/status", json: { ready: true } })
    const doc = yield* page.open({ url: "https://example.test/article", html: "<article>Notes</article>" })
    yield* doc.expectScript(Overlay)
    const overlay = doc.overlay("notes-overlay")
    const status = overlay.locator("output")
    yield* status.expectText("Idle")
    yield* overlay.button("Start").click({ command: commands.Start })
    yield* status.expectText("Ready")
  })
})`,
    "In offline Chrome, set or replace an exact method and URL for fetches made by the installed extension worker. Direct requests from toolbar popups, preview documents and frames cannot use these routes. Supply json with optional status, unavailable: true for a connection failure, or stall: true to hold a worker request. Check the held request with network.expectPending({ method, url }). Replacing the route aborts it. For page requests use page.open responses.",
    "Use a declared origin and supply the extension’s normal host permissions. A route alone does not prove a request. Check a resulting change. For a covered overlay command, call expectScript first and scope the input to the closed shadow host.",
    ["Test.Fixture.compose", "Test.Fixture.Network", "BrowserTest.Page", "Chrome.Overlay"],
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
    "Test a Chrome upgrade in a disposable Linux Docker container with --network none. Set reviewedSha256 to the trusted ZIP’s 64-digit lowercase hex digest and run bun lapel verify --target chrome --offline --previous-zip ./previous.zip --json. The host sets LAPEL_PREVIOUS_ZIP inside the runner. Call installPrevious first, replace the unpacked extension in place with upgrade, then check expectSameId. Omit previous and these steps for a fresh install.",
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
    "BrowserTest.NewTab",
    `BrowserTest.scenario("SaveNote", {
  target: NewTab,
  source: import.meta.url,
  uses: { newTab: BrowserTest.NewTab, storage: BrowserTest.Storage },
  run: ({ newTab, storage }) => Effect.gen(function* () {
    const first = yield* newTab.open(NewTab)
    const second = yield* newTab.open(NewTab)
    yield* first.fill("textarea", "Buy tea")
    yield* storage.expectRaw("note", [], "Buy tea")
    yield* second.expectText("textarea", "Buy tea")
    yield* first.reload()
    yield* second.close()
  })
})`,
    "Open the Chrome page that replaces the new tab and check that this extension serves it. Each open returns its own handle, so one scenario can compare several tabs.",
    "Chrome only. The extension must declare the new tab passed to open. Pass { contains: true } to expectText for a substring.",
    ["Chrome.NewTab", "BrowserTest.Storage", "BrowserTest.newTab"],
  ],
  [
    "BrowserTest.Browser",
    `BrowserTest.scenario("KeepNote", {
  target: NewTab,
  source: import.meta.url,
  uses: { browser: BrowserTest.Browser, newTab: BrowserTest.NewTab },
  run: ({ browser, newTab }) => Effect.gen(function* () {
    const tab = yield* newTab.open(NewTab)
    yield* tab.locator("textarea").type("Buy tea")
    yield* browser.restart()
    const reopened = yield* newTab.open(NewTab)
    yield* reopened.expectText("textarea", "Buy tea")
  })
})`,
    "Quit Chrome and open it again with the same profile and extension ID, or restore the session’s tabs. The scenario gets a profile of its own.",
    "Chrome only. Handles opened before a restart are closed.",
    ["Chrome.NewTab", "BrowserTest.NewTab", "Browser.Storage.document"],
  ],
  [
    "BrowserTest.Popup",
    `BrowserTest.scenario("Enable", {
  target: Panel,
  covers: [Commands.Save],
  source: import.meta.url,
  installation: fixture.installation,
  uses: { page: BrowserTest.Page, popup: BrowserTest.Popup, network: BrowserTest.Network, storage: BrowserTest.Storage },
  run: ({ page, popup, network, storage }) => Effect.gen(function* () {
    yield* fixture.setup({ network, storage })
    yield* page.open({ url: "https://example.test/article", html: "<article>Notes</article>" })
    yield* popup.open(Panel)
    const toggle = popup.switch("Enabled")
    yield* toggle.expectChecked(false)
    yield* toggle.click({ command: Commands.Save })
    yield* toggle.expectChecked()
    yield* popup.expectNoOverflow()
    yield* popup.screenshot("enabled")
    yield* popup.preview({ width: 320, height: 420, reducedMotion: true })
    yield* popup.expectNoLoopingAnimations()
    yield* popup.endPreview()
    yield* popup.close()
  })
})`,
    "Use fixture from Test.Fixture.compose and Commands from the Panel.mutation example. Open the fixture page before the installed toolbar. Locate a single control by role and name or CSS. Preview opens a separate document for layout checks. End it to return to the toolbar. Use screenshot for a measurement and expectScreenshot for a comparison against a reviewed PNG.",
    "Preview and screenshots cannot prove a toolbar command. Use the real toolbar and check a change. popup.expectAction sends a separate request for an exact success or declared error. Close the popup before upgrading or terminating the worker.",
    ["BrowserTest.Extension", "BrowserTest.Page", "Test.Fixture.compose", "Panel.mutation"],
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
    'Compare versioned values with expect or selected primitive fields with expectFields. Seed raw JSON to start from existing data. Use expectRaw(key, path, expected) for an exact match, [] for the whole value, expectAll for the entire storage area or expectAbsent for a missing key. Pass { area: "sync" } to these four for synced data. In installed Chrome cases, corrupt a stored value to test recovery or take a checkpoint of named keys.',
    "expectUnchanged checks whole values and observed writes, with an optional wait of up to five seconds. A change reversed while the observer is detached during replacement can escape detection.",
    ["BrowserTest.Extension", "Browser.Storage.record"],
  ],
  [
    "BrowserTest.Faults",
    "{ faults: BrowserTest.Faults }",
    "Refuse a local write, simulate unavailable storage, or hold or drop an action reply in an installed Chrome case. Check the effect with expectInjected() and recover() before testing the restored state.",
    "An armed fault must be observed. A lost reply can follow a completed write. Confirm state before deciding what to do next.",
    ["BrowserTest.Storage", "BrowserTest.Background", "BrowserTest.Clock"],
  ],
  [
    "BrowserTest.Clock",
    "{ clock: BrowserTest.Clock }",
    "Pause and advance the installed Chrome worker clock to exercise timer-driven behavior.",
    "Page clocks and worker clocks are separate. Advance only after the worker clock has paused.",
    ["BrowserTest.Background", "BrowserTest.Faults"],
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
  "Register a scoped Effect in lapel.tests.ts. For a standard scenario, target a command, context menu, popup or new tab. For a Chrome-only installation, target a worker, automatic script, popup or new tab. See BrowserTest.Page for a fresh install and BrowserTest.Extension for an upgrade.",
  'BrowserTest.scenario("CopyTitle", { target: Shortcut, source: import.meta.url, uses: { page: BrowserTest.Page, keyboard: BrowserTest.Keyboard, clipboard: BrowserTest.Clipboard }, run: ({ page, keyboard, clipboard }) => Effect.gen(function* () { yield* page.open({ html: "<title>Notes</title>" }); yield* keyboard.press(Shortcut); yield* clipboard.expectText("Notes") }) })',
  [...services.map(([symbol]) => symbol), "Test.Fixture.compose"],
  [
    "Choose a unique name per target. Standard keyboard, menu and clipboard checks require an isolated display and cannot run in installation scenarios.",
    "For a failed step, inspect failures in the receipt. Use the case, stepIndex and control to find the operation in the registered file. Check any measurements, then follow rerun with the same fixture inputs.",
    'Use installation: { network: "offline", origins: ["https://example.test"] } and BrowserTest.Page. Run bun lapel verify --target chrome --offline --json for an isolated Docker runner with --network none.',
    "List UI commands in covers. Name each on a locator click or Enter or Space press, then check a changed exact value on the same locator and property or a new storage match. A command label associates the input with an outcome without observing internal dispatch.",
    'Use synthetic data for screenshots. Pass --artifacts ./captures to save PNGs in an empty directory. Add --baselines ./approved for yield* popup.expectScreenshot("enabled"). Comparisons are exact unless threshold or maxDiffPixels is set.',
    "Use covers: [Capture.GetSource] to include this group in bun lapel test --target chrome --id Capture/GetSource --layer browser --offline --json. Verification requires an observed result on the current build for the target and every covered resource or action.",
  ],
)

catalog.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

export function api(symbol?: string) {
  const release = { package: name, version, effectVersion }
  if (symbol === undefined) return { ...release, symbols: catalog }
  const canonical = symbol
    .replace(/^Chrome(Test)?\./, "Browser$1.")
    .replace(/^Fixture\./, "Test.Fixture.")
    .replace(/^Benchmark\./, "Test.Benchmark.")
    .replace(/^Storage\./, "Browser.Storage.")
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
