# Chrome runtime

A popup and a context menu can use the same page action. Keep the contract in its own module so the popup can call the action without importing its implementation. The [runtime fixture](../packages/lapel/test/runtime-browser/) and its [extension roots](../tests/browser/runtime-build.ts) run in isolated Chrome with `bun run test:runtime`.

## Share a contract

Put this in `contract.ts`. The entry points to the module that exports the page handlers.

```ts
import { Schema } from "effect"
import * as Chrome from "lapel/chrome"

export const Page = Chrome.ContentScript("Page", {
  entry: new URL("./page.ts", import.meta.url).href,
  injection: "on-demand",
  world: "isolated",
})

export const Read = Page.contract("Read", { success: Schema.String })
```

In `page.ts`, export each implementation once by name. Use `Action.local` to call another action on the same script. Both callers share the endpoint's setup. A local dependency only accepts messages if a popup, command or menu also targets it.

```ts
import { Effect } from "effect"
import { Action } from "lapel"
import * as Chrome from "lapel/chrome"
import { Page, Read } from "./contract.ts"

export const ReadPage = Read.implement(Effect.succeed(() => Effect.sync(() => document.title)))

export const Copy = Page.action(
  "Copy",
  { error: Chrome.ClipboardError },
  Effect.gen(function* () {
    const read = yield* Action.local(ReadPage)
    const write = yield* Chrome.Clipboard.write
    return () => Effect.flatMap(read(), write)
  }),
)
```

## Mount a popup

Export the panel from `popup.ts`. Its setup acquires clients synchronously during planning and again in the browser. The returned Effect runs in the generated popup's `#root`. Use `Effect.addFinalizer` or `Effect.forkScoped` for resources that should stop on pagehide. Load browser-only dependencies inside the mount Effect so Bun can evaluate the declaration without a DOM.

Import local styles with `import "./style.css"` in the popup entry. Lapel bundles them as `popup.css`. Generated starters include `css.d.ts` for TypeScript. In an older project, add `declare module "*.css" {}` to a `css.d.ts` file at the project root.

```ts
import { Effect } from "effect"
import * as Chrome from "lapel/chrome"
import { Read } from "./contract.ts"

export const Panel = Chrome.Popup(
  "Panel",
  { entry: import.meta.url, title: "Page title" },
  Effect.gen(function* () {
    const read = yield* Chrome.client(Read)
    return (root) =>
      Effect.gen(function* () {
        root.textContent = yield* read().pipe(
          Effect.catch(() => Effect.succeed("Couldn't read this page.")),
        )
      })
  }),
)
```

Yield `Panel` and `Chrome.ContextMenu("copy-title", { title: "Copy title", contexts: ["page", "frame"] }, Copy)` in your extension roots. A popup alone also reaches its contract's implementation. Menu and command actions take no argument. For a selection menu, include `"selection"` and read the selected range inside the clicked frame.

To include a toolbar icon, add `icons: { 16: "icons/small.png" }` to the extension metadata and save the PNG at `public/icons/small.png`. The CLI copies the [public assets](tooling.md). For a programmatic build, pass `build(extension, { outdir: "dist", publicDir: "public" })`. A missing icon stops the build before it replaces the previous output.

## Targets and failures

- A popup client captures the active tab when the popup opens. An event uses its supplied tab and frame. Chrome must grant access to the target, including the clicked frame. A cross-origin frame can be inaccessible.
- Calls use the document ID returned by injection. Navigation after injection fails delivery without replay. Chrome does not supply the original document ID on a menu click, so navigation before injection can change the document.
- A client returns a decoded success or raises a declared error, `Chrome.TransportError` or `Chrome.ActionDefect`. Worker failures log the route and set a per-tab `!` badge where possible. A successful worker action clears it.
- Yield `Chrome.shortcut`, `Chrome.openShortcuts` or `Chrome.closePopup` in popup setup. The returned operations read the assigned shortcut for a command name, open keyboard settings or close the panel. An unassigned shortcut returns `undefined`.

## Storage, clipboard and page UI

```ts
const Size = Chrome.Storage("size", {
  version: 2,
  schema: Schema.NumberFromString,
  migrations: { 1: Schema.Number },
})
```

Yield `Size.read` and `Size.write` in setup. A call to `read()` decodes either version to a number. Only an explicit `write(16)` persists the current format. Each migration decodes a single previous version directly to the current value type. Handle `StorageError.reason` to distinguish a missing record, a newer version or damaged data.

Use `Chrome.Clipboard.write` in the focused secure document. When saving a preview, copy once and handle any subsequent storage failure separately.

For an overlay that must survive the popup, yield `Chrome.ContentUI("Picker")` in content setup. Its mount operation accepts a scoped Effect and returns once setup finishes. The document owns the session until dismissal, replacement by the same ID or pagehide.

```ts
yield* mount(({ root, signal, dismiss }) =>
  Effect.sync(() => {
    root.textContent = "Press Escape to cancel"
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") dismiss()
      },
      { signal },
    )
  }),
)
```

A picker can replace a separate notice while both are on the page. A mount that would wait on its own setup, scoped work or cleanup raises a defect, even if another overlay is involved. To close the current instance, call `dismiss()`. Request its replacement from outside that session.
