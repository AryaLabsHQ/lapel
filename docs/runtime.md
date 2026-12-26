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

## Read from the popup

In `popup.ts`, resolve the same `Page.Read` in the popup. The returned call injects the isolated script on demand. Only the shared declarations need to be imported into this module.

```ts popup.ts
import { Effect } from "effect"
import { Binding } from "lapel"
import * as Chrome from "lapel/chrome"
import { Page } from "./resources.ts"

export const Panel = Chrome.Popup(
  "Panel",
  { entry: import.meta.url, title: "Page title" },
  Effect.gen(function* () {
    const { read } = yield* Binding.resolve({ read: Page.Read }, "popup")
    return (root) =>
      Effect.gen(function* () {
        root.textContent = yield* read().pipe(
          Effect.catch(() => Effect.succeed("Couldn't read this page.")),
        )
      })
  }),
)
```

Popup setup runs synchronously during planning and again in the browser. The returned Effect runs in the generated popup’s `#root`. Load browser-only dependencies inside that Effect. Use `Effect.addFinalizer` or `Effect.forkScoped` for resources that should stop on pagehide.

Import local styles with `import "./style.css"` in the popup entry. Lapel bundles them as `popup.css`. Generated starters include `css.d.ts` for TypeScript. In an older project, add `declare module "*.css" {}` to a `css.d.ts` file at the project root.

## Connect the triggers

In `extension.ts`, register the popup and a menu targeting `Page.Copy`. For a selection menu, include `"selection"` and read the selected range inside the clicked frame.

```ts extension.ts
import { Effect } from "effect"
import { Extension } from "lapel"
import * as Chrome from "lapel/chrome"
import { Panel } from "./popup.ts"
import { Page } from "./resources.ts"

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
- Resolve `Chrome.shortcut`, `Chrome.openShortcuts` or `Chrome.closePopup` in the popup to read the assigned shortcut for a command name, open keyboard settings or close the panel. An unassigned shortcut returns `undefined`.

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

Use `{ copy: CopyAndSave }` in the page’s `uses` or resolve it in the popup. Each host writes from its own focused, secure document. Handle both `Chrome.ClipboardError` and `Chrome.StorageError` when using this binding. A storage failure means the copy already happened. Retrying the whole operation could overwrite a newer clipboard value.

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
