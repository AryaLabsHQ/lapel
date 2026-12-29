# Develop a browser extension

Use Bun 1.5.0. From a checkout of this repository, run

```sh
bun install --frozen-lockfile
bun lapel create ../page-outline
cd ../page-outline
bun install
bun run typecheck
bun lapel inspect
bun lapel build
```

Use `--template popup` or `--template complete` for the [worker-backed Chrome starters](starters.md). The rest of this guide uses the default minimal starter.

The starter toggles an outline around the active page with Ctrl+Shift+Y or Command+Shift+Y on macOS. In `resources.ts`, `Page.Mark` declares the action. The shortcut in `extension.ts` targets it and `page.ts` implements it.

When run from this checkout, the generator uses a relative `file:` dependency on the local framework. Lapel resolves symbolic links before computing that path. Keep the checkout available. If you move either folder, update the dependency and run `bun install` again.

For a standalone project, run `bunx --package @lapeljs/core create-lapel page-outline`. This pins the installed npm version instead of pointing into the tool cache.

When adding Lapel to an existing TypeScript project, enable both `strict` and `exactOptionalPropertyTypes` in `tsconfig.json`, as in the starter. This keeps an omitted field distinct from an explicit `undefined` in typed commands and Effect UI messages.

The local binaries are `lapel` and `create-lapel`. Running `bun create-lapel ../page-outline` is equivalent to the create command above. Choose a new or empty destination. Lapel refuses to replace existing work.

When running the repository tests with a populated Bun cache, set `LAPEL_TEST_OFFLINE=1` to keep the standalone starter installation offline.

## Choose a browser

Leaving out `targets` declares only Chrome. To add desktop Firefox to the starter, keep its `shortcut` declaration, add these imports and replace the default export in `extension.ts`.

```ts
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"

export default Extension.make(
  "Outline",
  {
    name: "Page Outline",
    version: "1.0.0",
    targets: [
      Chrome.Target(),
      Firefox.Target({ id: "outline@lapel.example", dataCollection: { required: ["none"] } }),
    ],
  },
  shortcut,
)
```

Choose a stable Firefox add-on ID for your project. Lapel accepts an email-style ID or a GUID in braces. The `dataCollection` declaration describes your extension’s data practices. The starter only draws a local outline. Review your own code before adopting its declaration. You can omit this option for inspection, checks and unpacked builds. A Firefox ZIP requires an explicit declaration.

Omitting `--target` selects Chrome, even when the project declares only Firefox or Safari. These commands work in the updated starter or [Markdown It](../examples/markdown-it/extension.ts).

```sh
bun lapel inspect --target firefox --json
bun lapel check --target firefox --changed --json
bun lapel build --target chrome
bun lapel build --target firefox
bun lapel zip --target firefox
```

| Target    | Minimum version | Background for shortcuts and menus | Menu permission | Default output  |
| --------- | --------------- | ---------------------------------- | --------------- | --------------- |
| `chrome`  | 106             | Service worker                     | `contextMenus`  | `dist/`         |
| `firefox` | 153 desktop     | Event page                         | `menus`         | `dist-firefox/` |
| `safari`  | 27 on macOS     | Event page                         | `contextMenus`  | `dist-safari/`  |

Use the same on-demand content scripts, popup commands, context menus, shortcuts, local storage and overlays across targets. Each build includes only the selected browser’s runtime and the permissions requested by reachable resources. [Explicit workers, automatic content scripts](chrome.md) and [new tab pages](new-tab.md) require Chrome. Registering one on Firefox or Safari gives `LAPEL_TARGET_UNSUPPORTED`.

### Build for Safari on macOS

Add `import * as Safari from "@lapeljs/core/safari"` to the starter and include `Safari.Target()` in `targets` alongside the other browsers. For Safari alone, use `targets: [Safari.Target()]`. The [Safari shortcut](../examples/shortcut/safari.ts) shares the original command and page handler. Try it from the repository root.

```sh
bun lapel inspect examples/shortcut/safari.ts --target safari --json
bun lapel check examples/shortcut/safari.ts --target safari --changed --json
bun lapel build examples/shortcut/safari.ts --target safari
bun lapel zip examples/shortcut/safari.ts --target safari
```

Check the manifest for `activeTab` and `scripting` from `mark-page`. Lapel sets the [minimum Safari version](https://developer.apple.com/documentation/safariservices/optimizing-your-web-extension-for-safari) and registers the shortcut listener in a nonpersistent background page. Safari requires a description. If you omit `description` or leave it blank, Lapel uses the extension name in the Safari manifest.

To test manually in an isolated macOS environment, follow Apple’s [temporary installation guide](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension). In Safari, choose **Settings → Developer → Add Temporary Extension** and select `examples/shortcut/dist-safari/` or its ZIP. On an ordinary HTTPS page, try **Command+Shift+Y** and look for a green outline. Safari removes temporary extensions on quit or after 24 hours.

Lapel targets desktop Safari only. It produces unsigned web extension files and leaves Xcode packaging, signing and distribution to you.

Use these rules when sharing declarations with Safari.

- **Shortcuts.** Safari uses the `mac` suggestion when present. Use `shortcutOverrides.safari.mac` to change it for Safari alone. In a popup’s `uses`, wrap the keyboard settings binding with `Browser.whenSupported(Browser.Capability.openShortcuts, Browser.openShortcuts)`. It resolves to `undefined` on Safari, so hide the link there. The command’s `.shortcut` binding still reads the assigned key.
- **Clipboard.** A Safari content script needs a user gesture to write. Inspection marks that binding with `requiresUserGesture: true`. Shortcuts and menus run the selected action during script injection to preserve the gesture. Inspection reports `script-injection` for these routes. Popup calls to a page use `document-rpc` and cannot transfer a clipboard gesture. Write from the focused popup instead. Only a popup write requests `clipboardWrite`. Handle [clipboard errors](runtime.md#share-a-binding-across-hosts) without automatically retrying.
- **Testing.** Story, Scene and Play run without Safari. Use [SafariDriver](dev.md#safari) for development and installation checks. [Verification](verification.md#verify-every-declared-target) reports a blocked result for interactions that require native input.

### Share resources and handle differences

Use `@lapeljs/core/browser` for shared declarations and `@lapeljs/core/browser/testing` for popup fixtures. Existing `@lapeljs/core/chrome` and `@lapeljs/core/chrome/testing` imports still work. Reuse each declaration by reference across callers.

Firefox on Linux reserves Ctrl+Shift+Y for [Downloads](https://support.mozilla.org/en-US/kb/keyboard-shortcuts-perform-firefox-tasks-quickly). Add `shortcutOverrides: { firefox: { linux: "Alt+Shift+Y" } }` beside the starter’s `shortcut` property, as in [Markdown It](../examples/markdown-it/src/Resources.ts). This changes only the Firefox Linux suggestion and preserves the command’s identity for callers that look up its assigned key.

For a feature that only some browsers support, choose a declaration in the roots of `Extension.make`, before any handler runs. For example, to suggest a ChromeOS key without losing the command on Firefox, replace the starter’s `shortcut` declaration with this one.

```ts
const common = { default: "Alt+Shift+Y", mac: "Command+Shift+Y" }
const description = "Toggle the page outline"
const shortcut = Browser.matchCapability(Browser.Capability.chromeosShortcut, {
  supported: Browser.Command(
    "mark-page",
    { description, shortcut: { ...common, chromeos: "Ctrl+Shift+U" } },
    Page.Mark,
  ),
  unsupported: Browser.Command("mark-page", { description, shortcut: common }, Page.Mark),
})
```

Only the selected branch registers resources. JavaScript still evaluates the arguments, so keep module initialization free of side effects. Use `Browser.whenSupported(capability, declaration)` to omit an optional root where the capability is missing.

In a handler’s `uses`, `Browser.whenSupported(capability, binding)` checks both the target browser and the host where the handler runs. For example, a content script cannot inject another script, so a binding guarded by `Browser.Capability.scripting` resolves to `undefined` there on all three browsers. Handle that case explicitly. The [popup fixtures](runtime.md#test-the-component-and-its-commands) can exercise both paths.

Run `bun lapel inspect --target firefox --json` on the modified starter. Look under `omissions` for the skipped capability, reason and any associated resource or binding field. In this example the Firefox manifest still contains `mark-page` with its common shortcut.

### Diagnose a target error

- `LAPEL_TARGET_UNDECLARED` means the requested browser is missing from `targets`. Check the default if you left out `--target`.
- `LAPEL_TARGET_UNSUPPORTED` identifies a requirement the browser cannot satisfy, such as an unconditional `shortcut.chromeos`. Check `target`, `capability`, `resource` and `field` when present.
- `LAPEL_FIREFOX_ID` and `LAPEL_FIREFOX_DATA_COLLECTION` point to invalid Firefox options.
- For `LAPEL_DRIVER_UNAVAILABLE` on Safari, check the [SafariDriver prerequisites](dev.md#safari) and finish any other WebDriver session.
- For `LAPEL_DRIVER_UNAVAILABLE` on Firefox, check the browser version and [executable path](dev.md#develop-in-desktop-firefox).
- `LAPEL_FIREFOX_DISPLAY` means the operation needs the [isolated Firefox runner](browser-tests.md#keep-native-input-isolated). An ordinary desktop session supports manual interaction and traces.

## Inspect the plan

`extension.ts` exports the result of `Extension.make` as its default export. Lapel imports this module and evaluates its reachable declarations with your process privileges. Only run these commands on trusted source. Keep module initialization and declarations free of side effects. The planner follows `uses` without calling action handlers, running startup Effects or mounting a popup.

```sh
bun lapel inspect
bun lapel inspect --json
```

The text report explains which resources request permissions. For the starter, `activeTab` and `scripting` both come from `mark-page → invoke → Page/Mark`. The JSON report includes the manifest, project-relative script paths, bindings and permission reasons. Inspect writes no build files. See [Diagnose an extension edit](agent.md) for API lookup, focused inspection, change reports, test layers and traces.

Pass an entry module after any of `inspect`, `build`, `dev` or `zip` to work from another directory. For example, from this repository run `bun lapel inspect examples/shortcut/extension.ts`. The defaults for source watching, `public/` and the output directory follow the directory containing the entry. For build, zip and development, `--outdir` selects an absolute path or a path relative to that directory. Machine development (`dev --json`) defaults to `.lapel/dev` on Chrome and `.lapel/firefox/dev` on Firefox to keep generated instrumentation separate from production output.

## Develop in an isolated browser

For [desktop Firefox](dev.md#develop-in-desktop-firefox), use `bun lapel dev --target firefox` with Firefox 153 or later on `PATH`. For Chrome, install the matching Chrome for Testing binary once, then start development.

```sh
bunx playwright@1.66.1 install --no-shell chromium
bun lapel dev
```

Open a regular web page in the new browser window and try the shortcut. Edit the outline color in `page.ts` and save. After the reload message, refresh the page before trying the shortcut again. Existing tabs can still contain DOM changes made by the previous script.

Each rebuild uses a fresh Bun process. If a build fails or the browser rejects the extension, Lapel reports the error and watches for the next edit, even on the first load. Successful reloads preserve the extension ID and storage.

Lapel checks source content, including public files and literal relative imports outside the entry directory. See [development sessions](dev.md) for the browser lifecycle and [source tracking](agent.md#read-the-change-report) for exclusions.

Use `--headless` for an unattended browser. Development enables the Chromium sandbox in both modes. Closing the browser or pressing Ctrl+C ends the session and discards its temporary profile. Your normal browser profile stays separate.

## Build and package

```sh
bun lapel build
bun lapel zip
```

Build creates an unpacked Manifest V3 extension in the [target’s output directory](#choose-a-browser). For static files, put only distributable assets in `public/`. A file at `public/images/logo.png` appears at `images/logo.png`. Hidden files are skipped. Symbolic links, special files and collisions with generated output fail the build. Match directory casing across all targets. For example, if Lapel generates `content/Page.js`, use `public/content/logo.png`. A capitalized `Content` directory would produce different results on different filesystems.

Programmatic builds opt in to copying assets with `publicDir`. By default the CLI resolves relative resource entries such as `"./page.ts"` from the entry module. If that module re-exports a definition from `src/extension.ts`, export `Extension.at(definition, import.meta.url)` from the nested file to resolve those entries from `src/`. Both the CLI and programmatic builds honor that explicit URL.

For a programmatic comparison, `yield* Extension.plan(project)` resolves the resources, bindings and permission requirements of each declared target. Pass that graph to `yield* Chrome.compile(graph)`, `yield* Firefox.compile(graph)` or `yield* Safari.compile(graph)` for a plan with a manifest. These Effects write no files. For one target, `plan(project, "safari")` from `@lapeljs/core/build` resolves just that target. Pass `target: "safari"` to `build` and choose a separate `outdir` for each browser.

When calling `plan` or `build` directly with relative entries, supply the definition’s file URL if it has none. For example, put this in `build.ts` next to `extension.ts` and run `bun build.ts`.

```ts
import { Effect } from "effect"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import extension from "./extension.ts"

const project = Extension.at(extension, new URL("./extension.ts", import.meta.url).href)
await Effect.runPromise(
  build(project, {
    outdir: `${import.meta.dir}/dist`,
    publicDir: `${import.meta.dir}/public`,
  }),
)
```

Choose an output directory outside `public/`, including when a symbolic link points into it. Otherwise subsequent builds could copy earlier bundles and ZIPs as assets. Lapel replaces an intact generated directory on successful builds, removing stale files. The hidden `.lapel` file records the generated paths and hashes. If you add or edit output files, move your work aside or choose a fresh `--outdir` before rebuilding.

Run `bun lapel size --json` to see which scripts account for the download. Compare the raw and gzip sizes, then check the largest inputs for a dependency that reached an unexpected entry, such as a rich text editor in a popup. Use `--target firefox` for the Firefox build. To measure how long a page takes to become usable, see [Measure extension startup](benchmark.md).

Zip builds again, verifies the inventory and writes a sibling file such as `dist-1.0.0-6bc294f9b1fb.zip`. The name includes the manifest version and a hash of the archive bytes. The manifest is at the root, and the inventory stays out. Identical inputs with the same toolchain produce the same archive. A changed build gets its own filename. To try the Chrome build, extract its archive to an empty folder and load it unpacked in Chrome.

For a release script, add `--json` to `build` or `zip`. Each prints one object to stdout.

```json
{
  "ok": true,
  "command": "zip",
  "schemaVersion": 1,
  "target": "chrome",
  "name": "Page Outline",
  "version": "1.0.0",
  "outdir": "/work/page-outline/dist",
  "path": "/work/page-outline/dist-1.0.0-6bc294f9b1fb.zip",
  "bytes": 48213,
  "sha256": "6bc294f9b1fb…"
}
```

`build` omits the last three fields. A failure exits nonzero with `ok: false`, a `code` and a `next` step. Older ZIPs stay beside the new one. If a script searches for `dist-<hash>.zip`, switch it to the returned path before upgrading to 0.6.

```sh
bun lapel zip --json | jq -er '.path'
```
