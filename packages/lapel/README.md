# Lapel

Build Manifest V3 extensions with Effect and Bun. One package includes the runtime, browser bindings, testing tools and CLI.

## Create an extension

Use Bun 1.5.0 and a new or empty directory.

```sh
bunx --package @lapeljs/core create-lapel page-outline
cd page-outline
bun install
bun run typecheck
bun lapel inspect
bun lapel build
```

Load the generated `dist/` directory as an unpacked extension in Chrome. Open an ordinary web page and press Ctrl+Shift+Y or Command+Shift+Y on macOS to toggle its outline.

The starter connects three files. In `resources.ts`, a content script declares the action that can run on the page.

```ts
import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"

export const Page = Browser.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: { Mark: Action.make({}) },
})
```

In `extension.ts`, a keyboard shortcut invokes `Page.Mark`. In `page.ts`, the implementation requests access to the document and applies the outline in an Effect. The browser test lives in `lapel.tests.ts`.

## Explore the project

```sh
bun lapel api Browser.ContentScript --json
bun lapel inspect --json
bun lapel check --changed --json
bun lapel zip
```

Use `@lapeljs/core/browser` for shared resources and `@lapeljs/core/testing` for tests. The starter targets Chrome. Firefox and Safari have separate targets and browser-specific capabilities. Keep TypeScript's `strict` and `exactOptionalPropertyTypes` enabled when adding Lapel to an existing project.
