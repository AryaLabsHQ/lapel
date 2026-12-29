# Run code when a Chrome page opens

This extension adds a reading time estimate to articles under `https://docs.example.test/guide/`. A reader tells the worker when it finds an article. The worker remembers one flag so the popup can welcome returning readers. When a guide changes routes with the History API, the worker asks the same document to refresh its estimate.

Use [on-demand actions](runtime.md) for work that starts with a click or shortcut. Explicit workers and automatic scripts require a Chrome target. Firefox and Safari reject both declarations.

Start with a [generated project](tooling.md). Move the starter’s `page.ts` outside the project. Put the six files below in the project root, replacing `resources.ts`, `extension.ts` and `lapel.tests.ts`.

## Declare access and timing

```ts resources.ts
import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const guide = "https://docs.example.test/guide/"

export const Panel = Browser.Popup("Panel", {
  entry: "./popup.ts",
  title: "Reading guide",
})

export const Reader = Chrome.ContentScript("Reader", {
  entry: "./reader.ts",
  injection: "automatic",
  world: "isolated",
  matches: [`${guide}*`],
  runAt: "document_idle",
  actions: { Refresh: Action.make({}) },
})

export const History = Browser.Storage.record("History", {
  area: "local",
  fields: { guideOpened: Schema.Boolean },
})

export const Visits = Chrome.Worker("Visits", {
  entry: "./worker.ts",
  permissions: { webNavigation: "Refresh estimates after guide route changes" },
  actions: {
    Seen: Action.make({ from: [Reader], error: Schema.Literal("SaveFailed") }),
    Status: Action.make({
      from: [Panel],
      success: Schema.Boolean,
      error: Schema.Literal("ReadFailed"),
    }),
  },
})
```

`matches` limits injection to matching top-level documents. The worker’s `webNavigation` permission can expose navigation events beyond those pages. Filter events before using them. For a page-load-only reader, omit that permission, the worker’s `events` and the reader’s `actions`. Its setup can then return `void` on both paths.

Lapel infers `storage` from the bindings below. Give each explicit worker permission a nonempty reason. If direct browser calls need host access, add a worker grant such as `hosts: { "https://docs.example.test/*": "Read the current guide tab URL" }`. Host grants cover the whole host and must end in `/*`. A worker grant requires a named HTTP or HTTPS host. A scheme of `*` covers both. To run a script on every site or on local files, [state a reason](#match-every-page).

```ts extension.ts
import { Effect } from "effect"
import { Extension } from "@lapeljs/core"
import { Panel, Reader, Visits } from "./resources.ts"

export default Extension.make(
  "Guide",
  { name: "Reading guide", version: "1.0.0" },
  Effect.gen(function* () {
    yield* Visits
    yield* Reader
    yield* Panel
  }),
)
```

One explicit worker shares the service worker with Lapel’s shortcut and menu listeners. Default-export each entry’s implementation. Bun imports the entries during planning, so keep browser access inside Effects.

### Declare a permission without a worker

If a page needs a Chrome permission outside Lapel's bindings, include a permission resource in the extension declaration. This example grants access to the active tab after a user gesture.

```ts
const Access = Chrome.Permissions("Access", {
  permissions: { activeTab: "Read the current tab when the user clicks the action" },
})
```

Include `Access` alongside the page. Check the generated manifest with `bun lapel inspect --json`. If a binding already requests the permission, let the binding supply it.

## Register listeners before the first event

```ts worker.ts
import * as Chrome from "@lapeljs/core/chrome"
import { Context, Effect, Layer } from "effect"
import { guide, History, Reader, Visits } from "./resources.ts"

class VisitLog extends Context.Service<
  VisitLog,
  { readonly markSeen: () => Effect.Effect<void, "SaveFailed"> }
>()("Guide/VisitLog") {}

export default Visits.implement({
  uses: { save: History.write },
  layer: ({ save }) =>
    Layer.succeed(VisitLog, {
      markSeen: () =>
        save({ guideOpened: true }).pipe(Effect.mapError(() => "SaveFailed" as const)),
    }),
  actions: {
    Seen: Chrome.Worker.action(VisitLog, (log) => log.markSeen, {
      authorize: (sender) => sender.tab?.incognito === false,
    }),
    Status: {
      uses: { read: History.read },
      run: ({ read }) =>
        Effect.gen(function* () {
          const { guideOpened } = yield* read().pipe(Effect.mapError(() => "ReadFailed" as const))
          if (guideOpened._tag === "Malformed") return yield* Effect.fail("ReadFailed" as const)
          return guideOpened._tag === "Present" && guideOpened.value
        }),
    },
  },
  events: {
    Route: {
      source: Chrome.Navigation.historyChanged,
      uses: { refresh: Reader.Refresh },
      run: ({ refresh }, { tabId, documentId, frameId, url }) => {
        if (frameId !== 0 || !url.startsWith(guide)) return Effect.void
        return refresh
          .at({ tabId, documentId })()
          .pipe(Effect.catch(() => Effect.logDebug("Could not refresh guide")))
      },
    },
  },
})
```

Each worker action needs a nonempty `from` list of distinct, registered popup or automatic script declarations. Import the same objects at every call site. Lapel checks the caller during planning. On receipt it checks the extension ID and Chrome’s sender metadata against the configured popup URL or a matching top frame. Chrome identifies a frame, so two scripts sharing that frame and matching URL are indistinguishable to the receiver.

Use the synchronous `authorize(sender, input)` predicate to narrow access after payload decoding. Rejected requests never reach `run`. Bind `Chrome.sender` in an action’s `uses` for further checks inside the Effect. Chrome can withhold `sender.tab.url`. If a current route or account is required, verify it before acting and decline when evidence is missing. Never trust a caller ID supplied in a payload.

### Bind an Effect service

`Seen` uses `Chrome.Worker.action` to select a function from the worker’s `VisitLog` service. Lapel calls the selector only after the request passes the caller, payload and authorization checks. Omit the third argument when the declared `from` policy is sufficient.

For an action with a payload, the selected function receives the decoded value. Its Effect must match the action’s success and error schemas. Supply the service and any additional services its Effect requires through the worker’s `layer`. Declare the layer’s browser bindings in the worker’s top-level `uses`. For direct access to an action’s own bindings, use `{ uses, run }` as in `Status`.

### Send an action to a document

Only a worker can address an automatic action. Pass `tabId` and exactly one of `documentId` or `frameId`. Use the document ID when a replacement page must never receive the action. A frame can survive a navigation. Lapel sends once to an existing reader and never injects a missing one. A lost reply can mean the action already ran.

### Worker lifetime

Lapel installs action and event listeners on each start before acquiring the shared `layer`. Pass a Layer directly, or supply top-level `uses` and a `layer` factory to build services from bindings. Keep setup synchronous. For slow restoration, fork scoped work and let the handlers that need the result wait for it. Keep top-level `await` out of the entry and its imports. Persist accepted changes promptly because abrupt worker termination can skip finalizers.

A worker without actions can still implement a setup Effect directly. Register custom listeners synchronously, remove them in finalizers and declare any grants needed by direct Chrome calls.

For a navigation’s document ID, use `Chrome.Navigation.committed`. `beforeNavigate` fires too early. Use `Chrome.Tabs.removed` to release per-tab state. Debugger events and detach notifications need an explicit `debugger` grant. Check the relevant source with `bun lapel api Chrome.Debugger.event --json`.

## Estimate reading time

```ts reader.ts
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { Reader, Visits } from "./resources.ts"

export default Reader.implement({
  uses: { context: Chrome.context, doc: Chrome.document, seen: Visits.Seen },
  run: ({ context, doc, seen }) =>
    Effect.gen(function* () {
      if (context.incognito) return null
      const note = doc.createElement("p")
      const refresh = () =>
        Effect.sync(() => {
          note.remove()
          const article = doc.querySelector("article")
          const text = article?.innerText.trim()
          if (!article || !text) return
          note.textContent = `${Math.ceil(text.split(/\s+/).length / 200)} min read`
          article.prepend(note)
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => note.remove()))
      yield* refresh()
      if (note.isConnected) {
        yield* Effect.forkScoped(
          seen().pipe(Effect.catch(() => Effect.logWarning("Could not confirm guide status"))),
        )
      }
      return { Refresh: refresh }
    }),
})
```

Setup must finish synchronously. Fork ongoing work with `Effect.forkScoped` and return one handler per declared action. Returning `null` closes the scope without listening in that document. `Chrome.context` treats an unavailable incognito flag as private. In callbacks and after awaits, check `context.active()` before using the runtime. Detecting revocation closes the script scope.

This example expects the article at `document_idle` and when the history event arrives. A dynamic site may render later. Observe its article container if needed. At `document_start` even the body may be missing. For a script without actions, use `{ uses, run }` with a void result or a setup Effect. For a [shadow mount](#mount-effect-ui-on-the-page), declare a separate `Chrome.Overlay`.

## Mount the popup

```ts popup.ts
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Panel, Visits } from "./resources.ts"

const Message = UiSchema.TaggedEnum({ Loaded: { text: Schema.String }, Failed: {} })
const commands = Panel.commands(
  Message,
  {
    Refresh: {
      uses: { status: Visits.Status },
      run: ({ status }) =>
        status().pipe(
          Effect.match({
            onSuccess: (seen) =>
              Message.Loaded({ text: seen ? "Welcome back." : "Open a guide to begin." }),
            onFailure: () => Message.Failed(),
          }),
        ),
    },
  },
  { onDefect: () => Message.Failed() },
)

const component = Html.component({
  name: "Greeting",
  model: Schema.Struct({ text: Schema.String }),
  message: Message,
}).make({
  init: ($) => $.set({ text: "Checking…" }).run(commands.Refresh.make()),
  update: {
    Loaded: ($, { text }) => $.evolve({ text }),
    Failed: ($) => $.evolve({ text: "Could not read guide status." }),
  },
  view: (h, model) => h.p(model.text),
})

export default Panel.implement({ component, commands })
```

Calls can fail with the declared error, `Browser.TransportError` or `Browser.ActionDefect`. Here all three show a failure message. See [popup commands](runtime.md#render-a-popup-with-effect-ui) to test the UI. For a renderer you already own, use `Panel.mount((root) => Effect.sync(() => root.replaceChildren("Ready")))` and add a scoped finalizer for renderer cleanup.

## Match every page

A script or overlay that cannot name its hosts can use `<all_urls>`, `*://*/*`, `https://*/*` or `file:///*`. State why in `broadAccess`.

```ts
export const Viewer = Chrome.Overlay("Viewer", {
  entry: "./viewer.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["<all_urls>"],
  broadAccess: "Any address can answer with JSON",
  runAt: "document_idle",
})
```

Planning fails without a reason, and a reason without a broad pattern is an error. `inspect` prints the reason beside the script. `check` lists the pattern under `contentMatches`. Lapel adds no host permission. Chrome still warns people at installation that the extension can read data on all websites.

`<all_urls>` includes local files. Chrome runs a script there only after the user turns on **Allow access to file URLs** for the extension.

## Start an automatic script on demand

An extension that reads JSON responses can skip most pages. A keyboard tool can listen from the start of the document and wait for the first shortcut before starting its interface. On Chrome, add `activation` to an automatic isolated content script or overlay.

```ts
export const Viewer = Chrome.Overlay("Viewer", {
  entry: "./viewer.ts",
  activation: { entry: "./detect.ts", load: "inline" },
  injection: "automatic",
  world: "isolated",
  matches: ["<all_urls>"],
  broadAccess: "Any address can answer with JSON",
  runAt: "document_idle",
})
```

The activation in `detect.ts` decides from the page alone.

```ts
import * as Activation from "@lapeljs/core/chrome/activation"
import { Effect } from "effect"

export default Activation.make(({ close, start }) =>
  Effect.sync(() => {
    if (/^(application|text)\/.*json/i.test(document.contentType)) start()
    else close()
  }),
)
```

Call `close()` when the page can never use the script. This releases its listeners and prevents a later start. Leave the activation open if it still needs to listen for a shortcut.

With `load: "inline"`, Chrome reads the whole file. Lapel waits to run the full script until the activation calls `start`. No new permission is needed. Import the activation helper directly and keep the dependencies small. The build rejects an activation that imports a resource declaration. Pass values through `start` because the two entries can have separate copies of a module.

To own a shortcut, listen in the activation and forward each event. This is `keys.ts`.

```ts
import * as Activation from "@lapeljs/core/chrome/activation"
import { Effect } from "effect"

export interface Keys {
  readonly follow: (next: (event: KeyboardEvent) => void) => void
}

export default Activation.make<Keys>(({ active, start }) =>
  Effect.gen(function* () {
    let handler: ((event: KeyboardEvent) => void) | undefined
    const controller = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
    const onKey = (event: KeyboardEvent) => {
      if (!event.isTrusted || !active()) return
      if (event.type === "keydown" && event.altKey)
        start({
          follow: (next) => {
            handler = next
          },
        })
      // An inline load has run the full script by now, so it sees the key that started it.
      handler?.(event)
    }
    for (const type of ["keydown", "keyup"] as const)
      window.addEventListener(type, onKey, { capture: true, signal: controller.signal })
  }),
)
```

The full script reads the value with `Chrome.activated`.

```ts
import Keys from "./keys.ts"

export default Lens.implement({
  uses: { keys: Chrome.activated(Keys) },
  run: ({ keys }) => Effect.sync(() => keys.follow(handleShortcut)),
})
```

Keep the listener that needs priority in the activation. It keeps its place ahead of listeners the page adds later. Forward the first event too. Only the first call to `start` takes effect. The activation and the script share a lifetime. Always check `active()` and the event’s origin before handling input. Actions on the full script are unavailable until it starts.

Use `load: "worker"` when a Chrome service worker already has scripting permission and host access for every match. This keeps the full script in a separate file. Starting it is asynchronous, so buffer input that arrives during the handoff. Lapel checks existing access at build time. A failed injection ends the session without retrying.

In a test, pass the activation to `BrowserTest.scriptHost(Lens, lens, keys)` to run both entries. For an overlay fixture, supply the value with `BrowserTest.activated(Keys, value)`.

## Run in the page’s world

A script with `world: "main"` shares globals with the page. Use it to read or patch something only the page’s own JavaScript can reach. Default-export one scoped Effect.

```ts
export const Probe = Chrome.ContentScript("Probe", {
  entry: "./probe.ts",
  injection: "automatic",
  world: "main",
  matches: ["https://docs.example.test/*"],
  runAt: "document_start",
})
```

```ts
export default Probe.implement(
  Effect.gen(function* () {
    window.docsVersion = "2"
    yield* Effect.addFinalizer(() => Effect.sync(() => delete window.docsVersion))
  }),
)
```

The page can observe, replace or call anything this script touches. Lapel therefore gives it no `uses`, actions, storage or messaging, and a worker action cannot list it in `from`. Never put a secret in its source. If an isolated script must hear from it, use a DOM event and treat the payload as untrusted input from the page.

The scope closes when the document leaves for good and survives the back-forward cache. Extension reloads cannot reach the page’s world, so a tab keeps the old script until it reloads. `lapel trace` and installed scenarios cannot observe a main-world script. Check its effect on the page. Declaring one raises the minimum Chrome version to 111.

## Test a lost reply

```ts lapel.tests.ts
import * as BrowserTest from "@lapeljs/core/browser/testing"
import * as Test from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Visits } from "./resources.ts"

export default [
  Test.worker(
    "Visits/Status",
    import.meta.url,
    Effect.gen(function* () {
      const worker = yield* BrowserTest.worker(Visits, { Status: () => Effect.succeed(true) })
      yield* worker.dropNextReply(Visits.Status)
      const error = yield* Effect.flip(worker.call(Visits.Status))
      if (typeof error === "string" || error._tag !== "TransportError" || error.stage !== "send") {
        return yield* Effect.fail("Expected a lost reply")
      }
      yield* worker.expectCalls(Visits.Status, 1)
    }),
  ),
]
```

`Test.worker` registers a local case. `BrowserTest.worker` scripts responses and exercises the contract with simulated sender metadata. A dropped reply runs the handler once. `failNextSend` skips it. Try `replyMalformed` or `delayNextReply` to exercise decoding or timing. Supply a handler factory to recreate volatile state on `restart()`.

To exercise the actual worker Layer, policy and listeners, use `BrowserTest.workerHost(Visits, implementation)` with a test Chrome adapter and yield its `setup` in a scope. Use `BrowserTest.scriptHost` with a fixture document for an automatic entry. Neither establishes installed behavior.

## Check the package

```sh
bun run typecheck
bun lapel inspect --id Panel/Refresh --json
bun lapel test --id Visits/Status --layer worker --json
bun lapel zip
```

[Inspect the grants](agent.md#inspect-chrome-entries), then load the extracted ZIP in a disposable Chrome profile. Use local fixtures for the example URLs.

1. Open `https://docs.example.test/other/intro` with an article. Expect no estimate and the popup message “Open a guide to begin.”
2. Close the popup and stop the worker. Open `https://docs.example.test/guide/intro` with a 200-word article. Expect “1 min read”. Once the flag is stored, reopen the popup and expect “Welcome back.”
3. Replace the article with 400 words, then call `history.pushState({}, "", "/guide/next")` in the same document. Check for exactly one “2 min read” estimate.

## Mount Effect UI on the page

Declare an overlay with the same injection rules as an automatic script. It has a command table like a [popup](#mount-the-popup). The renderer loads only in the document where the overlay runs.

```ts
import * as Chrome from "@lapeljs/core/chrome"

export const Overlay = Chrome.Overlay("Overlay", {
  entry: "./overlay.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://docs.example.test/guide/*"],
  runAt: "document_idle",
})
```

Use `Overlay.commands` to declare the commands. In `overlay.ts`, mount the component and subscribe to URLs. See the [complete example](../packages/lapel/test/shadow/fixture.ts).

```ts
import * as Browser from "@lapeljs/core/browser"
import css from "./overlay.css" with { type: "text" }

export default Overlay.implement({
  uses: { navigation: Browser.navigation },
  component: ({ navigation }) => overlay(navigation.urls),
  commands,
  mount: { type: "shadow", host: "guide-overlay", root: "guide", styles: [css] },
})
```

Lapel waits for the body, attaches the host and mounts Effect UI without updating the page head. Import each stylesheet as text. Viewport mounts let clicks through by default. Set `pointer-events: auto` on interactive controls.

Lapel resets the host element with inline `!important` styles, starting with `all: initial`. They win over `:host` rules in your stylesheet. Set fonts, colors and layout on the mount root, such as `#guide` here.

The shadow root is closed by default. With `mode: "open"`, page scripts can use `host.shadowRoot` to read rendered text, change controls and trigger clicks. Even with a closed root, the page can remove the host and observe keystrokes. Collect sensitive input in the extension popup and keep authorization checks in the worker.

A replacement under the same script ID, host removal or runtime revocation tears down the mount, subscriptions and commands. A same-document navigation can leave the widget mounted.

### Decide before mounting

Add `prepare` when an overlay should appear on only some matching pages or needs data for its first render. It resolves `uses` and returns the component’s props. Return `null` to close the script and leave the page untouched.

```ts
export default Viewer.implement({
  uses: { settings: Settings.read },
  commands,
  mount: { type: "shadow", host: "json-viewer", root: "viewer", placement: "page" },
  prepare: ({ settings }) =>
    Effect.gen(function* () {
      if (!document.contentType.includes("json")) return null
      const text = document.querySelector("body > pre")?.textContent
      if (!text) return null
      const { showSizes } = yield* settings()
      return { text, showSizes: showSizes._tag === "Present" && showSizes.value }
    }).pipe(Effect.catch(() => Effect.succeed(null))),
  component: Json,
})
```

Declare matching `props` on the component as a schema, such as `Schema.Struct({ text: Schema.String, showSizes: Schema.Boolean })`. Handle typed failures in `prepare`. After an unexpected failure Lapel leaves the page alone and logs the error’s name and code locations to the page’s console. It leaves out the message, which can quote the page.

`placement: "page"` waits for the page to finish parsing, then shows the overlay in place of the body’s content. Closing the overlay or a failure while rendering puts the original nodes back. If the page has replaced its own content meanwhile, that content stays. The default placement covers the viewport, and `"inline"` adds the host to the end of the body.

### Follow the page

`navigation.urls` emits the current URL and subsequent distinct URLs. Use `yield* navigation.watch({ intent, before, after })` for a scoped observer without an initial notification. Only `after` is required.

- Use `intent` to snapshot the old page before the site can render new content. A request can become a download or return no content, so an intent alone should never suspend a reader.
- Use `before` for a known same-document navigation or the first observable commit of an intercepted link. Check the resulting URL in `after` on a later browser task. Cancellation can leave the original URL in place.
- A new document gets its own scope. Without the Navigation API, Lapel uses events and polling, so the first notification may arrive after the URL changes. Prerendered documents wait for activation before starting automatic scripts.
