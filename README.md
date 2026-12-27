# Lapel

Build Manifest V3 extensions for desktop Chrome, Firefox and Safari with Effect and Bun. Declare the actions a popup, shortcut or menu can invoke. Lapel generates the manifest, background code and isolated scripts for the selected browser.

On Chrome, [connect a popup and an automatic content script to a service worker](docs/chrome.md). The reading guide checks who can call each action and sends updates to an existing document. [Test an upgrade offline](docs/installed.md) to check whether the saved flag survives and a new page wakes the worker.

For a Chrome popup that stays open, [refresh worker state after a write](docs/panel-state.md) and [restore preferences on a cold start](docs/persistent-state.md). To verify the packaged extension, [compose a fixture](docs/fixtures.md), [exercise a command](docs/journeys.md) and [compare its appearance](docs/visual.md) in [offline Chrome](docs/offline.md). A [failure report](docs/diagnostics.md) points to the step to rerun.

## Start a project

Use Bun 1.5.0. The starter pins `@lapeljs/core` and Effect and enables TypeScript’s `strict` and `exactOptionalPropertyTypes` options.

```sh
bunx --package @lapeljs/core create-lapel page-outline
cd page-outline
bun install
bun lapel inspect
bun lapel build
```

The starter targets Chrome by default. See [the local setup](docs/tooling.md) to work from a checkout and [Choose a browser](docs/tooling.md#choose-a-browser) to add targets. Chrome and Firefox support [live development](docs/dev.md) and [installed-extension tests](docs/browser-tests.md). On macOS, [SafariDriver](docs/dev.md#safari) can install and reload an extension in Safari 27 or later. Toolbar and native input tests remain blocked in that session.

## Check an edit

Use the [agent guide](docs/agent.md) to find a resource, see which tests and permissions an edit affects, and follow a command across the popup and page. From the extension directory run

```sh
bun lapel api Browser.ContentScript --json
bun lapel inspect --json
bun lapel check --changed --json
```

The first check establishes a baseline. Run it again after editing. With [development mode](docs/dev.md) running, Lapel can reuse the latest accepted test plan. Finish with [clean verification](docs/verification.md) in a separate browser profile.

## Try the shortcut

Use Bun 1.5.0 from `.bun-version`. From the repository root run

```sh
bun install --frozen-lockfile
bun run build:example
```

In `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select `examples/shortcut/dist`. Open an ordinary HTTPS page and press **Ctrl+Shift+Y** (**Command+Shift+Y** on macOS). The page gets a green outline. Each press increments the root element’s `data-lapel-count`. If the key is already taken, choose another in `chrome://extensions/shortcuts`.

The [resource declaration](examples/shortcut/resources.ts) describes the two actions that run on the page. The [extension](examples/shortcut/extension.ts) points the shortcut at `Page.Mark`.

```ts
import { Schema } from "effect"
import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"

export const Page = Browser.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    ReadTitle: Action.make({ success: Schema.String }),
    Mark: Action.make({}),
  },
})
```

In [page.ts](examples/shortcut/page.ts), `Page.implement` requires a handler for each action. `Mark` declares `uses: { doc: Browser.document, read: Page.ReadTitle }`. Lapel gives it the current document and a typed `read()` function. That call stays inside the page. Only `Mark` accepts messages from the worker.

See the [runtime guide](docs/runtime.md) to share actions between a popup and page, target a context menu, [read existing storage keys](docs/runtime.md#read-existing-local-storage-keys) and mount a page overlay.

## Try Markdown It

[Markdown It](examples/markdown-it/extension.ts) declares Chrome, Firefox and Safari. From the repository root, start a disposable Chrome profile with

```sh
bun install --frozen-lockfile
bunx playwright@1.66.1 install --no-shell chromium
bun lapel dev examples/markdown-it/extension.ts
```

For [desktop Firefox](docs/dev.md#develop-in-desktop-firefox), install the workspace dependencies and Firefox 153 or later, then run `bun lapel dev examples/markdown-it/extension.ts --target firefox`.

Open an HTTPS article in the disposable profile. Use **Copy page** to preview Markdown, right-click selected text to copy a passage, or choose **Pick element** to capture a heading, link or code block. The popup keeps the latest clip for copying again or downloading as a Markdown file.

For [Safari](docs/dev.md#safari), use `bun lapel dev examples/markdown-it/extension.ts --target safari` on a prepared Mac. To try the interactions above yourself, use [temporary installation](docs/tooling.md#build-for-safari-on-macos) in an isolated environment.

The [popup component](examples/markdown-it/src/Panel.ts) runs on Effect UI. Its [command table](examples/markdown-it/src/PanelCommands.ts) declares each browser binding and turns results into messages. See the [popup guide](docs/runtime.md#render-a-popup-with-effect-ui) for a complete example, including how to test commands with isolated bindings.

The [WXT porting guide](examples/markdown-it/PORTING.md) traces each route from its trigger to its Effect handler and explains which document gets the request.

## What runs where

- **Bun** imports the definition and evaluates the reachable resources. A resource has one identity per extension plan. Two consumers can share a declaration. Separate declarations with the same ID fail the build.
- **Planning** follows each handler’s named dependencies in `uses` and combines their permissions with explicit Chrome worker grants. The planner imports the entries with the privileges of the build process. Keep module initialization and declarations free of side effects and only build trusted projects.
- **The background script** registers listeners at startup in a Chrome service worker or a Firefox or Safari event page. A shortcut grants access to the event tab. Chrome and Firefox send the action request to the document ID returned by injection. Safari runs the action during injection to preserve the user gesture. Lapel never redirects or replays a request when a page disappears.
- **An on-demand script** initializes the handler lazily and runs it for every invocation. Use Effect schemas for `payload`, `success` and `error`. Omitting them means a void request, a void reply and no declared error. Lapel sends a void value as `null`.
- **An automatic script** starts in an isolated world when Chrome loads a matching document. It can call a worker action, receive requests addressed to that document or [mount Effect UI in a shadow root](docs/chrome.md#mount-effect-ui-on-the-page).

In the shortcut example, `page.ts` default-exports `Page.implement({ ... })` and keeps DOM work inside `run`. Use `bun lapel inspect examples/shortcut/extension.ts` to see why the extension needs each permission.

## Verify

```sh
bun run check
bun run test:browser
bun run test:runtime
bun run test:markdown
bun run test:dev
bun run test:native
bun run test:installed
bun run test:firefox
```

Install Chrome for Testing with `bunx playwright install --with-deps --no-shell chromium`. The browser checks use disposable profiles. Native input runs in a fresh Linux display. Install Docker for `test:native`, `test:installed` and `test:firefox` on all hosts. The other native checks use Docker on macOS. On Linux install Xvfb, xauth, xclip and xdotool.

- `test:browser` restarts the extension worker, exercises cold and warm shortcuts and checks which actions accept messages.
- `test:runtime` covers popup and overlay lifetimes, storage upgrades, frame targeting and navigation during delivery.
- `test:markdown` extracts a fresh ZIP and exercises the installed popup, menus, picker, clipboard, storage and download.
- `test:dev` exercises development reload and the generated starter in Chrome. It also builds the runtime guide outside the workspace, traces a failed save and checks the verification workflow.
- `test:native` exercises the [Markdown It scenarios](examples/markdown-it/test/Browser.cases.ts) in Chrome with an isolated system clipboard.
- `test:installed` exercises [installed scenarios](docs/installed.md) in offline Chrome. It checks upgrades, script execution, storage, action replies, cold worker startup, command outcomes and screenshots.
- `test:firefox` runs those scenarios on Firefox 153 and on a newer pinned release. It also checks live reload, popup traces and [verification across declared targets](docs/verification.md#verify-every-declared-target).
