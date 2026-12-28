# Lapel

Build browser extensions with Effect. Declare what a popup, shortcut or menu can do and give each action the browser APIs it needs. Lapel generates a Manifest V3 extension, explains the requested permissions and runs tests against the packaged code.

The `@lapeljs/core` package includes the runtime, browser bindings, testing tools and both CLI commands. Use Bun 1.5.0.

## Create an extension

Choose a new or empty directory.

```sh
bunx --package @lapeljs/core create-lapel page-outline
cd page-outline
bun install
bun run typecheck
bun lapel inspect
bun lapel build
```

In `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select the generated `dist/` directory. Open an ordinary HTTPS page and press **Ctrl+Shift+Y** (**Command+Shift+Y** on macOS) to toggle a green outline. If the shortcut is taken, choose another in `chrome://extensions/shortcuts`.

In `resources.ts`, the starter declares one action that can run on the page.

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

In `extension.ts`, the shortcut `mark-page` invokes `Page.Mark`. In `page.ts`, the handler requests `Browser.document` and changes the outline in an Effect. The scenario in `lapel.tests.ts` opens a fixture page, presses the shortcut and checks the result. Running that scenario requires an isolated Linux display for keyboard input.

## Choose a starter

The default `minimal` starter uses shared browser APIs. For Chrome, try Tempo with either of these commands.

```sh
bunx --package @lapeljs/core create-lapel tempo-popup --template popup
bunx --package @lapeljs/core create-lapel tempo-complete --template complete
```

The popup saves your reading pace through a service worker. The complete version also estimates reading time on matching pages and includes an offline fixture.

## Explore the project

Run these commands in the page-outline directory. Only inspect trusted projects. Planning imports the extension and its test registrations with your process privileges.

```sh
bun lapel api Browser.ContentScript --json
bun lapel explain mark-page --json
bun lapel doctor --json
bun lapel check --changed --json
bun lapel zip
```

Use `api` to read the installed version's signatures and examples. Use `explain` to follow the shortcut to the page and see why it needs `activeTab` and `scripting`. Run `check --changed` before and after an edit to find affected resources and tests. A successful plan or ZIP alone gives no evidence that the shortcut worked.

## Browser support

Chrome is the default. Use `@lapeljs/core/browser` for shared declarations and `@lapeljs/core/testing` for test registrations. Keep TypeScript's `strict` and `exactOptionalPropertyTypes` enabled. Pin Lapel and Effect when upgrading a project. Before 1.0, minor releases can change public APIs.

- **Chrome 106+** supports explicit workers, automatic scripts and offline installation scenarios.
- **Desktop Firefox 153+** supports on-demand scripts, popups, shortcuts and menus. Declare a Firefox ID and include a data collection declaration before creating a ZIP.
- **Safari 27+ on macOS** supports the shared extension APIs with gesture restrictions on clipboard writes. SafariDriver can install and reload the extension. Check toolbar, menu and shortcut behavior separately.

Declare each additional target in `Extension.make` and pass `--target firefox` or `--target safari` to the CLI. Compare `bun lapel inspect --json` for each target before packaging.

## License

MIT. See the LICENSE file in this package.
