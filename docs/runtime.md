# Browser runtime

Build a popup that reads the page title and a context menu that copies it. Both use the same action. The popup calls it across the extension boundary. The menu’s handler calls it inside the page.

Start with a [generated project](tooling.md) and replace or add these four files. Run `bun run typecheck`, `bun lapel inspect` and `bun lapel build` from that project. The [browser fixture](../packages/lapel/test/runtime-browser/) exercises both paths in Chrome with `bun run test:runtime` from the Lapel workspace.

## Declare what can run on the page

In `resources.ts`, put the schemas alongside the script’s entry. The CLI resolves `./page.ts` relative to `extension.ts`. For a programmatic build, [set the base URL](tooling.md#build-and-package) or supply an absolute file URL.

```ts resources.ts
import { Schema } from "effect"
import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"

export const Page = Browser.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    Read: Action.make({ success: Schema.String }),
    Copy: Action.make({ error: Browser.ClipboardError }),
  },
})

export const Panel = /* @__PURE__ */ Browser.Popup("Panel", {
  title: "Page title",
  entry: "./popup.ts",
})
```

`Read` returns a string. `Copy` can fail with a clipboard error. Add a `payload` schema for an action that accepts input. A shortcut or context menu must point to an action with no input.

## Implement the actions

In `page.ts`, default-export one implementation table. Each property of `uses` names a dependency for `run`. The planner follows these dependencies without running the handlers. Missing handlers, cycles and dependencies unavailable in this host fail before the browser loads the extension.

```ts page.ts
import { Effect } from "effect"
import * as Browser from "@lapeljs/core/browser"
import { Page } from "./resources.ts"

export default Page.implement({
  Read: {
    uses: { doc: Browser.document },
    run: ({ doc }) => Effect.sync(() => doc.title),
  },
  Copy: {
    uses: { read: Page.Read, write: Browser.Clipboard.write },
    run: ({ read, write }) => Effect.flatMap(read(), write),
  },
})
```

A sibling call such as `read()` stays in the same script. Lapel exposes `Page.Read` to incoming messages only if a popup, command or menu also targets the action. Import the same declaration everywhere. Recreating one under the same ID gives it a different identity.

## Render a popup with Effect UI

If you already have a renderer, [mount it with a scoped Effect](chrome.md#mount-the-popup). The example below uses Effect UI to connect a command to the page. For a single action, [map the reply with `Panel.command`](panel-state.md#map-an-action-to-a-message). To watch a Chrome worker, declare the popup with `Chrome.Popup` and [reconcile reads after writes](panel-state.md#watch-a-read-and-reconcile-a-write).

Declare the popup alongside the page. Lapel uses `entry` to load the component and `title` for the toolbar action. Add `styles: ["./popup.css"]` here if you have a stylesheet. Style paths use the same base as entries. The build emits one local stylesheet and links it from the generated HTML. The optional pure annotation lets Bun omit the unused popup and its UI services from the content script when both entries import the same resource module.

In `popup.ts`, pass the message schema and named operations to `Panel.commands`. Each operation creates an Effect UI `Command.Service`. The component can issue `Commands.Read.make()` without knowing how the page is reached.

```ts popup.ts
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Page, Panel } from "./resources.ts"

const Message = UiSchema.TaggedEnum({
  Loaded: { title: Schema.String },
  Failed: {},
})

const Commands = Panel.commands(
  Message,
  {
    Read: {
      uses: { read: Page.Read },
      run: ({ read }) =>
        read().pipe(
          Effect.match({
            onSuccess: (title) => Message.Loaded({ title }),
            onFailure: () => Message.Failed(),
          }),
        ),
    },
  },
  { onDefect: () => Message.Failed() },
)

const Title = Html.component({
  name: "Title",
  model: Schema.Struct({ text: Schema.String }),
  message: Message,
}).make({
  init: ($) => $.set({ text: "Reading…" }).run(Commands.Read.make()),
  update: {
    Loaded: ($, { title }) => $.evolve({ text: title }),
    Failed: ($) => $.evolve({ text: "Couldn't read this page." }),
  },
  view: (h, model) => h.p(model.text),
})

export default Panel.implement({ component: Title, commands: Commands })
```

Use the same declaration and message schema in the command table and component. For a command that takes arguments, add `args: { text: Schema.String }`, accept `({ write }, { text })` in its handler, and issue it with `.make({ text })`. The component receives no root props. Keep ordinary Effect UI commands that need no browser bindings on `Command.make`.

The planner follows every registered command's `uses` without executing `run`. Only include operations the panel needs. When the popup opens, Lapel builds their Layer once and mounts the component into `#root` with `BrowserHost.mountEffect`. Closing the popup interrupts commands and subscriptions and releases the mount. Keep browser access inside commands or subscriptions so the entry can also load during planning.

Popup and [shadow UI](chrome.md#mount-effect-ui-on-the-page) commands run concurrently by default. Set `mode: "switch"` on a command to interrupt earlier runs when a newer request supersedes them, or `mode: "queue"` to serialize runs. Interrupting the caller cannot undo a write that already reached the worker.

Convert typed failures to messages in `run`. Use `onDefect` for unexpected failures. It receives the command name. Handle a known partial result at the point it occurs. For example, [Markdown It](../examples/markdown-it/src/PanelCommands.ts) keeps the copied preview when saving fails. A generic failure handler cannot tell whether a write took effect.

### Test the component and its commands

[Markdown It's test cases](../examples/markdown-it/test/Panel.cases.ts) exercise three different boundaries. Effect UI Story checks model changes and the commands issued. HTML Scene checks the rendered controls. HTML Play runs the real Layer with isolated bindings supplied by `@lapeljs/core/browser/testing`.

Pass the **default export** of `popup.ts` to `BrowserTest.popup` inside an Effect scope. For this panel, a single fixture suffices.

```ts
import { Effect } from "effect"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import implementation from "./popup.ts"
import { Page } from "./resources.ts"

const fixture = BrowserTest.popup(implementation, {
  bindings: [BrowserTest.action(Page.Read, () => Effect.succeed("Example"))],
})
```

The fixture uses the declared request and reply codecs. To simulate a blocked tab, use `BrowserTest.action(Page.Read, { transportFailure: "inject" })`. This fails after request encoding and skips the page handler. A missing, duplicate or unrelated fixture fails setup. For other panels, add `BrowserTest.storage`, `BrowserTest.shortcut` and `BrowserTest.clipboard` as needed. Check toolbar access, permissions, focus and downloads in a real browser.

Fixtures default to Chrome. For a popup with [optional bindings](tooling.md#share-resources-and-handle-differences), pass the target alongside `bindings`. Use `target: Firefox.Target({ id: "title@lapel.example" })` from `@lapeljs/core/firefox` or `target: Safari.Target()` from `@lapeljs/core/safari`. Supply only the fixtures that branch needs. The test host resolves the command services locally without launching a browser.

## Connect the triggers

In `extension.ts`, register the popup and a menu targeting `Page.Copy`. For a selection menu, include `"selection"` and read the selected range inside the clicked frame.

```ts extension.ts
import { Effect } from "effect"
import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { Page, Panel } from "./resources.ts"

export default Extension.make(
  "Title",
  { name: "Page title", version: "1.0.0" },
  Effect.gen(function* () {
    yield* Panel
    yield* Browser.ContextMenu(
      "copy-title",
      { title: "Copy title", contexts: ["page", "frame"] },
      Page.Copy,
    )
  }),
)
```

A menu action runs in the frame that was clicked. Add `frame: "top"` to run it in the top-level page wherever the click lands, for example to copy the article when someone right-clicks an embedded ad. Without it, the action needs access to the clicked frame. `activeTab` does not reach a sandboxed or cross-origin frame, so the click does nothing there.

To include a toolbar icon, add `icons: { 16: "icons/small.png" }` to the metadata and save the PNG at `public/icons/small.png`. The CLI copies [public assets](tooling.md#build-and-package). A missing icon stops the build before it replaces the previous output.

The example uses the default Chrome target. To build the same four modules for desktop Firefox, [declare both targets](tooling.md#choose-a-browser) in the metadata. The page handlers, popup and test fixtures use the same `Browser` resources on both.

## Targets and failures

- A popup using Lapel’s page actions captures the active tab when it opens. An event uses its supplied tab and frame. The browser must grant access to the target, including the clicked frame. A cross-origin frame can be inaccessible.
- Safari registers menus each time its event page loads. With only `activeTab`, WebKit can hide menus inside a subframe, including menus for selected text. Lapel doesn't request extra host permissions or redirect a frame action to the parent page.
- On every browser, popup requests to on-demand page actions use the document ID returned by injection. Chrome and Firefox use the same path for shortcuts and menus. On Safari, shortcuts and menus start the action during injection to preserve the gesture. The background script uses a one-time receipt to collect the reply from that same document.
- Navigation before injection can change the document in the selected frame. Navigation after injection can prevent delivery or hide the result of an action that already ran. Lapel never retries either operation.
- A popup call returns a decoded success or raises a declared error, `Browser.TransportError` or `Browser.ActionDefect`. A failed shortcut or menu action logs the route and sets a per-tab `!` badge where possible. A successful action clears it.
- Use a command declaration’s `.shortcut` handle, `Browser.openShortcuts` or `Browser.closePopup` in a popup command to read the assigned shortcut, open keyboard settings or close the panel. An unassigned shortcut returns `undefined`. Make the settings binding [optional on Safari](tooling.md#build-for-safari-on-macos).

## Share a binding across hosts

Use `Binding.make` when several handlers share a sequence of operations. For example, add these declarations to `resources.ts` with imports for `Effect` from `effect` and `Binding` from `@lapeljs/core`.

```ts
const LastTitle = Browser.Storage("lastTitle", {
  version: 1,
  schema: Schema.String,
})

export const CopyAndSave = Binding.make("CopyAndSave", {
  uses: { write: Browser.Clipboard.write, save: LastTitle.write },
  run: ({ write, save }, title: string) => write(title).pipe(Effect.andThen(() => save(title))),
})
```

Add `{ copy: CopyAndSave }` to `uses` in either a page action or a popup command. Each host writes from its own focused, secure document. Handle both `Browser.ClipboardError` and `Browser.StorageError` when using this binding. A storage failure means the copy already happened. Retrying the whole operation could overwrite a newer clipboard value.

For a format change, supply decoders for earlier versions. For example, with `Browser.Storage("size", { version: 2, schema: Schema.NumberFromString, migrations: { 1: Schema.Number } })`, a call to the bound `read()` decodes either version to a number. Only an explicit `write(16)` persists the current format. Each migration decodes a single previous version directly to the current value type. Handle `StorageError.reason` to distinguish a missing record, a newer version or damaged data.

## Read existing storage keys

If worker callbacks need a synchronous value before the first read finishes, [wrap the record in a persistent cell](persistent-state.md) and choose a safe starting value.

Use `Browser.Storage.record` for an extension that already stores individual keys without a version wrapper. The record name identifies the declaration. The field names are the actual storage keys. Each must start with an ASCII letter and use only letters, digits, hyphens and underscores. Declare each key once per area, including across versioned and raw storage.

```ts
const Preferences = Browser.Storage.record("Preferences", {
  area: "local",
  fields: { paused: Schema.Boolean, size: Schema.NumberFromString },
})
```

Bind `Preferences.read` and `Preferences.write` in `uses`. One `read()` decodes each field independently. A `Present` field carries its decoded `value`. A missing key yields `Missing`, and unreadable data yields `Malformed`. A failed storage call fails the Effect with `Browser.StorageError`. Decide how to handle each case before enabling work. The [reading guide](chrome.md#register-listeners-before-the-first-event) treats a missing flag as a first visit and shows an error for damaged data.

A read leaves storage untouched. A nonempty patch such as `write({ size: 16 })` writes the encoded string `"16"` and leaves `paused` alone. To test a malformed size alongside a real pause, supply `BrowserTest.storageRecord(Preferences, { raw: { paused: true, size: null } })` to a popup that uses the record.

Set `area: "sync"` to store the fields in Chrome’s synced storage. Sync has [small quotas](https://developer.chrome.com/docs/extensions/reference/api/storage#property-sync) and limits how often you can write. `Browser.Storage` takes the same optional `area` and defaults to local. Moving a declaration to another area leaves the old values where they were.

Call the bound `Preferences.remove(["size"])` to delete fields. A versioned value’s `remove()` takes no argument.

### Save a preference before the popup closes

Suppose the popup changes the text size while an overlay pauses the viewer. Writing a whole settings object from the popup could undo the other edit. Bind a session to the record above and send only the key that changed.

```ts
const Settings = Browser.Storage.preferences(Preferences, {
  defaults: { paused: false, size: 14 },
})

const Resize = {
  uses: { settings: Settings.session },
  args: { size: Schema.Number },
  run: ({ settings }, { size }) =>
    settings.edit({ size }).pipe(
      Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.SaveFailed() }),
    ),
}
```

Declare `Saved` and `SaveFailed` on your message schema. Keep the command in the default concurrent mode. The edit starts the storage call immediately. Queuing or switching commands can delay that call until after the popup disappears. Use `mode: "queue"` for ordered work when the page stays open until it completes. Reserve `mode: "switch"` for replaceable work such as a preview. Interrupting a task cannot recall a write the browser has accepted.

Bind the same session in a subscription and map `settings.states` to messages with a `Settings.State` field. Render `values`, which includes local edits. For a toggle, update the model in the same step that dispatches the edit. Otherwise a second press can arrive before the subscription reports the first change, and both presses can request the same value. Reconcile with the next session state. Missing keys use their defaults. Check `malformed` for keys that failed to decode. Reading them leaves the stored bytes untouched. Use the separate `Settings.read` binding for a single snapshot, for example in an overlay's `prepare`.

If `unsaved` has keys, keep the edits visible. A failed write can identify a limit in `failure?.limit`. For `WriteRate`, let the user retry later. For `ItemSize`, `ItemCount` or `Space`, reduce the data first. Offer an explicit `settings.retry()` command. The session protects keys changed elsewhere since the failed write. For text that needs to survive a closed page, use a [recoverable document](new-tab.md#recover-an-unfinished-edit).

### Prepare storage while a page loads

A popup can start reading the last clip before the main script runs. List the bindings the page already uses in `prepare` on the page implementation.

```ts
export default Panel.implement({
  component: PanelView,
  commands: Commands,
  prepare: [LastClip.read],
})
```

`Browser.Popup`, `Chrome.Popup` and `Chrome.NewTab` accept `prepare`. It takes the `read` of a versioned value or record, the `session` or `read` of preferences and the `session` of a [document](new-tab.md#open-the-document-sooner). A binding that no command or subscription uses fails planning with `LAPEL_PREPARE`. A page built with `mount` has no commands to check, so it can't prepare anything.

For ordinary records and preferences, the first matching read can use the early result. Lapel discards it if the read failed, the page wrote a key or Lapel observed a change to one of the keys. Later reads go to storage. The page still decodes and validates values. Preparation doesn't grant permissions or make a read a transaction.

The build adds `popup-startup.js` or `newtab-startup.js`, which the page loads ahead of its stylesheet and main script. It holds key names and none of your code. If the main script is missing, throws or can't mount, Lapel drops the early work.

### Store values under keys chosen at run time

Use a collection for one value per page, document or other ID. The prefix separates its keys from the rest of the area.

```ts
const Expansion = Browser.Storage.collection("Expansion", {
  area: "local",
  prefix: "expansion:",
  schema: Schema.Struct({ open: Schema.Boolean, savedAt: Schema.Number }),
})
```

Bind the operations you need. `read(key)` returns one `Present`, `Missing` or `Malformed` value. `write(key, value)` replaces it and `remove(keys)` deletes several at once. `entries()` returns a map of the whole collection, for example to delete the oldest values. Chrome has no prefix query, so `entries` reads the entire area first. A prefix that overlaps another declaration in the same area fails planning.

### Follow changes

Bind `changes` for a stream of later writes from any page or worker, including your own. A record emits only the fields that changed, a versioned value emits its new state and a collection emits a map by key. A removed key arrives as `Missing`. Unreadable data, including a newer version, arrives as `Malformed`. Read first if you need the current value.

Changes that arrive faster than the consumer reads them are merged, so it sees the latest value of each key. Lapel listens only while the stream runs. In a component, put it in the command table’s [`subscriptions`](new-tab.md#build-the-page-with-effect-ui). In a worker or script, fork it in the scope.

```ts
yield* Effect.forkScoped(
  changes.pipe(Stream.runForEach(({ paused }) => (paused ? apply(paused) : Effect.void))),
)
```

## Load a feature on demand

A new tab needs its editor right away. The backup exporter can wait until someone chooses **Download**. Set `lazyModules: true` on the popup or new tab, then load the exporter with `Browser.lazy`.

```ts
export const NewTab = Chrome.NewTab("NewTab", {
  title: "New Tab",
  entry: "./new-tab.ts",
  lazyModules: true,
})
```

```ts
const Backup = Browser.lazy("Backup", () => import("./backup.ts"))

const Commands = NewTab.commands(
  Message,
  {
    Download: {
      uses: { read: Note.read },
      run: ({ read }) =>
        Effect.flatMap(Backup, ({ download }) => download(read)).pipe(
          Effect.match({
            onSuccess: () => Message.Downloaded(),
            onFailure: () => Message.Failed(),
          }),
        ),
    },
  },
  { onDefect: () => Message.Failed() },
)
```

Keep the command's bindings in `uses` and pass the resolved clients to the exporter. Lapel can then check the extension's permissions before the module runs. If the file can't load, the Effect fails with `Browser.LazyModuleError`. For a view, use `Component.lazy` from Effect UI and supply a fallback for loading and failure.

```ts
const History = Component.lazy("History", () =>
  import("./history.ts").then((module) => module.History),
)

// Inside the page's view
History(h, {
  props: { note: model.note },
  fallback: ({ _tag }) => h.p(_tag === "Failure" ? "Couldn't load the history." : "Loading…"),
})
```

Import the feature dynamically wherever you need it. A static import would pull it back into startup, so the build rejects it with `LAPEL_LAZY_MODULE`. Type-only imports are fine. Shared code can still load with the page, and the page stylesheet includes the feature's CSS. All these files ship in the extension. A remote import fails the build.

Chrome and Firefox builds write each feature to its own file next to the page's script. Safari builds keep the features in the page's script. Content scripts and extension workers always stay in one file.

Compare startup size with the unsplit build. Shared chunks can cost more than the code you deferred.

## Run computation in a dedicated worker

Syntax highlighting can interrupt typing. Give the highlighter an action that accepts code and returns spans. The page can keep handling input while the worker computes them.

```ts
export const Highlighter = Browser.ComputeWorker("Highlighter", {
  entry: "./highlighter.ts",
  actions: {
    highlight: Action.make({
      payload: Schema.Struct({ code: Schema.String }),
      success: Schema.Array(Schema.Struct({ from: Schema.Int, to: Schema.Int })),
    }),
  },
})
```

In `highlighter.ts`, default-export one function per action.

```ts
export default Highlighter.implement({
  highlight: ({ code }) =>
    Effect.sync(() =>
      [...code.matchAll(/\b(?:const|return)\b/g)].map(({ 0: word, index }) => ({
        from: index,
        to: index + word.length,
      })),
    ),
})
```

Bind the action in a page command.

```ts
const Commands = NewTab.commands(
  Message,
  {
    Highlight: {
      uses: { highlight: Highlighter.highlight },
      args: { code: Schema.String },
      run: ({ highlight }, { code }) =>
        highlight({ code }).pipe(
          Effect.match({
            onSuccess: (spans) => Message.Highlighted({ spans }),
            onFailure: () => Message.Failed(),
          }),
        ),
    },
  },
  { onDefect: () => Message.Failed() },
)
```

The first call starts the worker. Calls from the same page share it until the page closes. Lapel checks requests and replies against the action schemas. Send the data the worker needs in the payload. Its handler has no page DOM or Lapel bindings.

If the worker crashes, calls in progress fail with `TransportError`. Lapel won't replay them. A later call can start a fresh worker. Interrupting a call can't stop synchronous computation already in progress.

In a page test, supply the result with `BrowserTest.action`.

```ts
BrowserTest.action(Highlighter.highlight, () => Effect.succeed([{ from: 0, to: 5 }]))
```

Popups and new tabs can call a compute worker on Chrome and Firefox. A content script can't, because it runs on the website's origin. A Safari target rejects the declaration with `LAPEL_TARGET_UNSUPPORTED`. In a popup shared with Safari, bind `Browser.whenSupported(Browser.Capability.computeWorker, Highlighter.highlight)` and handle `undefined`.

## Keep an overlay open after the popup closes

A content action can start a document-owned session. Call `ready()` once the page can handle input. The caller can then close its popup while the session keeps running.

```ts
const Notice = Browser.ContentUI("Notice", {
  uses: { doc: Browser.document },
  run: ({ doc }, session) =>
    Effect.gen(function* () {
      session.root.textContent = "Press Escape to dismiss"
      doc.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "Escape") session.dismiss()
        },
        { signal: session.signal },
      )
      session.ready()
      yield* Effect.never
    }),
})
```

Add `{ start: Notice.start }` to a content action’s `uses` and call `start()` in its handler. A failure before readiness reaches the caller. Returning before readiness is a defect. After readiness, completing the Effect, dismissing the notice, replacing it under the same ID or leaving the page ends the session. The session removes its shadow host and aborts its signal. Request replacement from outside the session to avoid waiting on its own cleanup.
