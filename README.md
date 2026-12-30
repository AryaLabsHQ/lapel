# [![Lapel](.github/assets/lapel.webp)](https://lapel.arya.sh/)

Build browser extensions with Effect.

A keyboard shortcut, a popup button and a context menu can all call the same typed action on a page. Declare the action once, give its handler the browser APIs it needs and let Lapel generate the Manifest V3 extension. You can trace a permission back to the code that requested it and test the packaged extension in a disposable browser.

Lapel targets desktop Chrome, desktop Firefox and Safari on macOS. Check the [browser support matrix](docs/capabilities.md) before choosing a starter. Explicit service workers and automatic content scripts require Chrome.

## Start a project

Use Bun 1.5.0 and a new or empty directory.

```sh
bunx --package @lapeljs/core create-lapel page-outline
cd page-outline
bun install
bun run typecheck
bun lapel inspect
bun lapel build
```

In `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select `page-outline/dist/`. Open an ordinary HTTPS page. Press **Ctrl+Shift+Y** (**Command+Shift+Y** on macOS) to toggle a green outline. If the shortcut is taken, reassign it in `chrome://extensions/shortcuts`.

Follow `mark-page` in `extension.ts` to `Page.Mark` in `resources.ts`. Its handler in `page.ts` asks for `Browser.document` and changes the outline in an Effect. Run `bun lapel explain mark-page --json` to see why the shortcut needs `activeTab` and `scripting`.

The default [starter](docs/starters.md) is `minimal`. For a working Chrome popup, try Tempo with `bunx --package @lapeljs/core create-lapel tempo --template popup`. Set a reading pace, close the popup and reopen it to check that the worker saved your choice. Choose `--template complete` to add a reading-time overlay on matching pages and an offline fixture.

## Check an edit

Run these commands in a trusted extension directory. Lapel imports project code with your process privileges.

```sh
bun lapel api Browser.ContentScript --json
bun lapel doctor --json
bun lapel check --changed --json
```

Run `bun lapel check --changed --json` again after editing to see affected resources, permissions and tests. In a Git checkout, [verify the change](docs/verification.md) with `bun lapel verify --smart --base HEAD --json`. Use [offline Chrome](docs/offline.md) for Tempo’s installed scenarios. Review which cases ran and which browser interactions still need evidence. Use [clean verification](docs/verification.md#verify-every-declared-target) for every browser you intend to ship.

For an agent working in an existing extension, start with the [Lapel skill](skills/lapel/SKILL.md) and [agent guide](docs/agent.md). Both use the API catalog in the project's installed package.

## Guides

- [Choose targets and package an extension](docs/tooling.md), [check your environment](docs/doctor.md) and [reload on save](docs/dev.md).
- [Replace the new tab page](docs/new-tab.md), [match every site](docs/chrome.md#match-every-page) or [show an overlay in place of a page](docs/chrome.md#decide-before-mounting).
- [Share an action across a popup and a menu](docs/runtime.md), [explain its dependencies](docs/explain.md) and [trace a call](docs/trace.md).
- [Bind a Chrome worker action to an Effect service](docs/chrome.md#bind-an-effect-service), [refresh an open popup](docs/panel-state.md) and [restore saved preferences](docs/persistent-state.md).
- [Test shortcuts and menus](docs/browser-tests.md) or [check an upgrade](docs/installed.md) in [offline Chrome](docs/offline.md). [Compose a fixture](docs/fixtures.md), [verify a command's outcome](docs/journeys.md) and [compare screenshots](docs/visual.md).
- [Read a failure report](docs/diagnostics.md) and [diagnose browser errors](docs/browser-errors.md).

See the [0.x API policy](docs/capabilities.md#api-policy-before-10) before upgrading. The examples below run from a source checkout.

## Try the shortcut

This example adds a counter to the starter’s shortcut. From the repository root run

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

See the [runtime guide](docs/runtime.md) to share actions between a popup and page, target a context menu, [read existing storage keys](docs/runtime.md#read-existing-storage-keys) and mount a page overlay.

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
- **An automatic script** starts in an isolated world when Chrome loads a matching document. It can call a worker action, receive requests addressed to that document or [mount Effect UI in a shadow root](docs/chrome.md#mount-effect-ui-on-the-page). A script can opt into [the page’s own world](docs/chrome.md#run-in-the-pages-world) without any extension access.

In the shortcut example, `page.ts` default-exports `Page.implement({ ... })` and keeps DOM work inside `run`. Use `bun lapel inspect examples/shortcut/extension.ts` to see why the extension needs each permission.

## Verify

Use the Bun version in `.bun-version` and Node 24. The site has its own lockfile. From the repository root, install both sets of dependencies and run the same local checks as CI.

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run verify
```

This runs the Effect typecheck, lint, formatting checks, local tests and a fresh documentation build with strict validation. Stop the Blume dev server in this checkout first. Use `bun lapel verify` inside an extension project to verify that extension.

### Browser suites

Run these separately with the browser prerequisites below.

```sh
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
- `test:runtime` covers popup and overlay lifetimes, lazy modules, compute workers, storage upgrades, frame targeting and navigation during delivery.
- `test:markdown` extracts a fresh ZIP and exercises the installed popup, menus, picker, clipboard, storage and download.
- `test:dev` exercises development reload, including edits to lazy modules and compute workers, and the generated starter in Chrome. It also builds the runtime guide outside the workspace, traces a failed save and checks the verification workflow.
- `test:native` exercises the [Markdown It scenarios](examples/markdown-it/test/Browser.cases.ts) in Chrome with an isolated system clipboard.
- `test:installed` exercises [installed scenarios](docs/installed.md) in offline Chrome. It checks upgrades, script execution, storage, action replies, cold worker startup, command outcomes and screenshots.
- `test:firefox` runs those scenarios on Firefox 153 and on a newer pinned release. It also checks live reload, popup traces and [verification across declared targets](docs/verification.md#verify-every-declared-target).

## Contribute

After installing the workspace, run `bun install --cwd site --frozen-lockfile` and `bun run dev:docs` to preview the [documentation site](site/README.md). See the [contributor guide](CONTRIBUTING.md) for browser checks and [security policy](SECURITY.md) for private reporting.

Lapel is available under the [MIT License](LICENSE).
