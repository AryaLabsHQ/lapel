# Chrome runtime

Build a popup that reads the page title and a context menu that copies it. Both use the same action. The popup calls it across the extension boundary. The menu’s handler calls it inside the page.

Start with a [generated project](tooling.md) and replace or add these four files. Run `bun run typecheck`, `bun lapel inspect` and `bun lapel build` from that project. The [browser fixture](../packages/lapel/test/runtime-browser/) exercises both paths in Chrome with `bun run test:runtime` from the Lapel workspace.

## Declare what can run on the page

In `resources.ts`, put the schemas alongside the script’s entry. The CLI resolves `./page.ts` relative to `extension.ts`. For a programmatic build, [set the base URL](tooling.md#build-and-package) or supply an absolute file URL.

```ts resources.ts
import { Schema } from "effect"
import { Action } from "lapel"
import * as Chrome from "lapel/chrome"

export const Page = Chrome.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    Read: Action.make({ success: Schema.String }),
    Copy: Action.make({ error: Chrome.ClipboardError }),
  },
})

export const Panel = /* @__PURE__ */ Chrome.Popup("Panel", {
  title: "Page title",
  entry: "./popup.ts",
})
```

`Read` returns a string. `Copy` can fail with a clipboard error. Add a `payload` schema for an action that accepts input. A shortcut or context menu must point to an action with no input.

## Implement the actions

In `page.ts`, default-export one implementation table. Each property of `uses` names a dependency for `run`. The planner follows these dependencies without running the handlers. Missing handlers, cycles and dependencies unavailable in this host fail before Chrome loads the extension.

```ts page.ts
import { Effect } from "effect"
import * as Chrome from "lapel/chrome"
import { Page } from "./resources.ts"

export default Page.implement({
  Read: {
    uses: { doc: Chrome.document },
    run: ({ doc }) => Effect.sync(() => doc.title),
  },
  Copy: {
    uses: { read: Page.Read, write: Chrome.Clipboard.write },
    run: ({ read, write }) => Effect.flatMap(read(), write),
  },
})
```

A sibling call such as `read()` stays in the same script. Lapel exposes `Page.Read` to incoming messages only if a popup, command or menu also targets the action. Import the same declaration everywhere. Recreating one under the same ID gives it a different identity.

## Render a popup with Effect UI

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

Use the same declaration and message schema in the command table and component. For a command that takes arguments, add `args: { text: Schema.String }`, accept `({ write }, { text })` in its handler, and issue it with `.make({ text })`. The component receives no root props. Keep ordinary Effect UI commands that need no Chrome bindings on `Command.make`.

The planner follows every registered command's `uses` without executing `run`. Only include operations the panel needs. When the popup opens, Lapel builds their Layer once and mounts the component into `#root` with `BrowserHost.mountEffect`. Closing the popup interrupts commands and subscriptions and releases the mount. Keep browser access inside commands or subscriptions so the entry can also load during planning.

Convert typed failures to messages in `run`. Use `onDefect` for unexpected failures. It receives the command name. Handle a known partial result at the point it occurs. For example, [Markdown It](../examples/markdown-it/src/PanelCommands.ts) keeps the copied preview when saving fails. A generic failure handler cannot tell whether a write took effect.

### Test the component and its commands

[Markdown It's test cases](../examples/markdown-it/test/Panel.cases.ts) exercise three different boundaries. Effect UI Story checks model changes and the commands issued. HTML Scene checks the rendered controls. HTML Play runs the real Layer with isolated bindings supplied by `lapel/chrome/testing`.

Pass the **default export** of `popup.ts` to `ChromeTest.popup` inside an Effect scope. For this panel, a single fixture suffices.

```ts
import { Effect } from "effect"
import * as ChromeTest from "lapel/chrome/testing"
import implementation from "./popup.ts"
import { Page } from "./resources.ts"

const fixture = ChromeTest.popup(implementation, {
  bindings: [ChromeTest.action(Page.Read, () => Effect.succeed("Example"))],
})
```

The fixture uses the declared request and reply codecs. To simulate a blocked tab, use `ChromeTest.action(Page.Read, { transportFailure: "inject" })`. This fails after request encoding and skips the page handler. A missing, duplicate or unrelated fixture fails setup. For other panels, add `ChromeTest.storage`, `ChromeTest.shortcut` and `ChromeTest.clipboard` as needed. Check toolbar access, permissions, focus and downloads in Chrome.

## Connect the triggers

In `extension.ts`, register the popup and a menu targeting `Page.Copy`. For a selection menu, include `"selection"` and read the selected range inside the clicked frame.

```ts extension.ts
import { Effect } from "effect"
import { Extension } from "lapel"
import * as Chrome from "lapel/chrome"
import { Page, Panel } from "./resources.ts"

export default Extension.make(
  "Title",
  { name: "Page title", version: "1.0.0" },
  Effect.gen(function* () {
    yield* Panel
    yield* Chrome.ContextMenu(
      "copy-title",
      { title: "Copy title", contexts: ["page", "frame"] },
      Page.Copy,
    )
  }),
)
```

To include a toolbar icon, add `icons: { 16: "icons/small.png" }` to the metadata and save the PNG at `public/icons/small.png`. The CLI copies [public assets](tooling.md#build-and-package). A missing icon stops the build before it replaces the previous output.

## Targets and failures

- A popup captures the active tab when it opens. An event uses its supplied tab and frame. Chrome must grant access to the target, including the clicked frame. A cross-origin frame can be inaccessible.
- Calls use the document ID returned by injection. Navigation after injection fails delivery without replay. Chrome does not supply the original document ID on a menu click, so navigation before injection can change the document.
- A popup call returns a decoded success or raises a declared error, `Chrome.TransportError` or `Chrome.ActionDefect`. Worker failures log the route and set a per-tab `!` badge where possible. A successful worker action clears it.
- Use a command declaration’s `.shortcut` handle, `Chrome.openShortcuts` or `Chrome.closePopup` in a popup command to read the assigned shortcut, open keyboard settings or close the panel. An unassigned shortcut returns `undefined`.

## Share a binding across hosts

Use `Binding.make` when several handlers share a sequence of operations. For example, add these declarations to `resources.ts` with imports for `Effect` from `effect` and `Binding` from `lapel`.

```ts
const LastTitle = Chrome.Storage("lastTitle", {
  version: 1,
  schema: Schema.String,
})

export const CopyAndSave = Binding.make("CopyAndSave", {
  uses: { write: Chrome.Clipboard.write, save: LastTitle.write },
  run: ({ write, save }, title: string) => write(title).pipe(Effect.andThen(() => save(title))),
})
```

Add `{ copy: CopyAndSave }` to `uses` in either a page action or a popup command. Each host writes from its own focused, secure document. Handle both `Chrome.ClipboardError` and `Chrome.StorageError` when using this binding. A storage failure means the copy already happened. Retrying the whole operation could overwrite a newer clipboard value.

For a format change, supply decoders for earlier versions. For example, with `Chrome.Storage("size", { version: 2, schema: Schema.NumberFromString, migrations: { 1: Schema.Number } })`, a call to the bound `read()` decodes either version to a number. Only an explicit `write(16)` persists the current format. Each migration decodes a single previous version directly to the current value type. Handle `StorageError.reason` to distinguish a missing record, a newer version or damaged data.

## Keep an overlay open after the popup closes

A content action can start a document-owned session. Call `ready()` once the page can handle input. The caller can then close its popup while the session keeps running.

```ts
const Notice = Chrome.ContentUI("Notice", {
  uses: { doc: Chrome.document },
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
