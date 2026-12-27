# Port a WXT extension to Lapel

Use Markdown It to follow one user action from the toolbar to the page and back. This example builds for Chrome, desktop Firefox and Safari on macOS from the same Manifest V3 declarations. It reimplements the behavior of [Saatvik Arya’s Markdown It 1.1.0](https://github.com/aryasaatvik/markdown-it/tree/02f650276457c9bdb1d5897b01fd8905acdf2e6e/apps/extension) with a new interface and icons. You can build it without that repository.

## Quickstart

From the Lapel workspace root, use the Bun version in `.bun-version`. Install the matching Chrome for Testing binary before the first development run.

```sh
bun install --frozen-lockfile
bunx playwright@1.66.1 install --no-shell chromium
bun lapel inspect examples/markdown-it/extension.ts
bun lapel dev examples/markdown-it/extension.ts
```

For [desktop Firefox](../../docs/dev.md#develop-in-desktop-firefox), install Firefox 153 or later and run `bun lapel dev examples/markdown-it/extension.ts --target firefox` after installing workspace dependencies.

For [Safari](../../docs/dev.md#safari), use a disposable Mac environment with Safari 27 or later and Remote Automation enabled. Run `bun lapel dev examples/markdown-it/extension.ts --target safari` there. End the session before running native tests.

In the disposable browser, visit an ordinary HTTPS page. Open **Markdown It** from the extensions menu.

- Choose **Copy page** to put the main content on the clipboard and preview the Markdown. The shortcut shown in the popup and the page’s right-click menu also copy the page.
- Highlight text and right-click **Copy Selection as Markdown** to keep inline formatting.
- Choose **Pick element**, then click a heading or use the up and down arrows and Enter. Clicking a syntax token copies its whole code block. Escape cancels.
- Reopen the popup to **Copy again** or **Download** the latest clip as a Markdown file.

The browser blocks injection on internal pages and can deny access to embedded frames. The picker operates in the top document. In-page copying needs a focused, secure page. Safari also requires a user gesture for content-script writes. A menu or shortcut can reach the page even if the browser denies the write. For a full page, use **Copy page** in the popup. Only the latest clip is saved locally, including its source URL. Stop the development session before building in the same directory.

On Safari, `activeTab` does not guarantee access to an embedded document. Check website access for the frame itself when testing the [`CopyFrame` and `CopySelection` cases](test/Browser.cases.ts). Safari may omit the menu inside an iframe created with `srcdoc`. The example requests no broad website permissions.

## Map the existing behavior

For each WXT entrypoint, record the trigger, the browser context that owns the operation, and what the user sees on success and failure. Check the code against a fixture. For example, the original extension declares a GitHub Flavored Markdown plugin but leaves it disabled. The [converter](src/Markdown.ts) uses Turndown directly and the [fixtures](test/Markdown.test.ts) pin the resulting Markdown.

| Trigger                        | Where the work runs                                                                                | Observable result                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Shortcut or page menu          | Background code sends `CopyPage` to the event target. The content script calls `ReadPage` locally. | Page Markdown includes the title, source and capture time. The page confirms the copy.         |
| Selection menu                 | `CopySelection` clones the live selection range in the clicked frame.                              | Inline formatting survives without a page header. A lost selection leaves the clipboard alone. |
| Popup **Copy page**            | The popup calls `ReadPage` and writes the result while it has focus.                               | Copy and preview agree. A restricted tab produces an error and preserves the previous clip.    |
| Popup **Pick element**         | `StartPicker` mounts a document-owned overlay. The popup closes once mounting succeeds.            | Choosing a link copies it without navigating. Canceling removes the overlay and listeners.     |
| **Copy again** or **Download** | The popup uses the displayed clip.                                                                 | No page access or reconversion is needed.                                                      |

## Map message handlers to contracts

For a new port, start with the [runtime guide](../../docs/runtime.md). Declare each content action in the script’s `actions` table with `Action.make`. Give data that crosses the boundary a schema. Keep live values such as a selection range inside the page handler. Use the same reference, such as `Page.ReadPage`, in the popup and in another handler’s `uses`. The popup gets a call to the targeted document. A sibling handler calls it locally.

Move shared work such as copying and saving into a `Binding.make` declaration. Each host resolves the binding’s dependencies in its own context, so a clipboard write runs where the user has focus. A shortcut or menu can target `Page.CopyPage` directly. The [shortcut](../shortcut/extension.ts) shows how to connect the trigger without importing its implementation.

## Move one route at a time

1. **Create a separate project.** Run `bun lapel create ../my-port` from the Lapel root with a new or empty destination. Install dependencies in that project. The starter points at the local framework. Keep the WXT project available to compare behavior. Inventory unsupported targets before replacing any entrypoint, especially persistent scripts and store submission.
2. **Declare the roots.** In [extension.ts](extension.ts), `Extension.make` declares the [browser targets](../../docs/tooling.md#choose-a-browser) and collects the command, two context menus and popup. The command and page menu point to the same action. Lapel generates the manifest, installs listeners and routes events. Use the event tab and frame. The page can change before injection. Once the browser returns an injected document ID, Lapel targets that document and fails if it disappears.
3. **Separate contracts from implementations.** [Resources.ts](src/Resources.ts) declares the isolated, on-demand content script and defines the shared action schemas. [Page.ts](src/Page.ts) implements every action with `Page.implement`. Both `CopyPage` and the [popup commands](src/PanelCommands.ts) list `Page.ReadPage` in `uses` and call `read()` inside `run`. Lapel resolves the call locally in the content script and sends a validated message from the popup. The converter stays in the content script.
4. **Keep browser work out of planning.** Declare the entry and stylesheet paths relative to [extension.ts](extension.ts). Put the packaged icons in `public/`. Bun evaluates the declarations during planning, so read the document through `Browser.document` inside a handler. The [Effect UI component](src/Panel.ts) renders the model and issues commands. `Panel.commands` supplies the browser bindings that those commands use at runtime.
5. **Give long-lived UI a document scope.** The `Browser.ContentUI` session owns the picker’s shadow root. In [Overlay.ts](src/Overlay.ts), the picker calls `ready()` after installing its input listeners. The popup can now close while the page waits for a trusted click or keystroke. The picker removes listeners before copying. Cancellation, replacement and page teardown also close the session.
6. **Make side effects explicit.** [CopyAndSave](src/Copy.ts) runs in whichever context has focus. It writes the clipboard first and then saves one versioned `lastClip` with [the same schema](src/Clip.ts). If storage is full, the popup keeps the new preview available for copying or downloading. Reopening shows the previous saved value. Never retry an uncertain write. The stored clip includes the source URL and page contents. This separate example starts empty. For a real in-place upgrade, inventory existing keys and prove the migration on a copy of the old data before switching.

## Review the result

```sh
bun lapel inspect examples/markdown-it/extension.ts --json
bun lapel inspect examples/markdown-it/extension.ts --target firefox --json
bun lapel inspect examples/markdown-it/extension.ts --target safari --json
bun test examples/markdown-it/test
bun lapel build examples/markdown-it/extension.ts
bun run test:markdown
bun run test:native
bun run test:firefox
bun lapel zip examples/markdown-it/extension.ts
bun lapel zip examples/markdown-it/extension.ts --target firefox
bun lapel zip examples/markdown-it/extension.ts --target safari
```

- Check the plans for `activeTab`, `scripting`, `clipboardWrite` and `storage`. Expect `contextMenus` on Chrome and Safari and `menus` on Firefox. Follow each reason back to its caller. On Safari, the popup requests `clipboardWrite` and the content script’s clipboard bindings carry `requiresUserGesture`. The example injects only on demand and has no broad host permission.
- Check the assigned shortcut in the popup. The default suggestion is Ctrl+Shift+Y. The macOS suggestion is Command+Shift+M. On Firefox for Linux, [an override](../../docs/tooling.md#share-resources-and-handle-differences) suggests Alt+Shift+Y because Ctrl+Shift+Y opens Downloads. A conflict can leave it unassigned. The shortcut control opens the editor on Chrome and Firefox. On Safari, [the popup command](src/PanelCommands.ts) uses `Browser.whenSupported` to omit the unavailable `openShortcuts` binding and show directions to **Safari → Settings → Extensions → Markdown It**.
- Use the workspace’s browser-test prerequisites for `bun run test:markdown`. It creates a fresh ZIP, extracts it and runs Chrome against the extracted files. Exercise both empty and saved states. Test a denied tab, a canceled picker and a second copy on the same page.
- Inspect `dist/`, `dist-firefox/` and `dist-safari/` under `examples/markdown-it/`, along with their adjacent ZIPs. Each has a root manifest, one background script, the shared content script, the popup HTML, JavaScript and CSS, and four icons. Safari also includes two scripts under `content/invoke/Page/` to start `CopyPage` and `CopySelection` during injection. The [target tests](test/Targets.test.ts) check the generated files. The Safari ZIP contains web extension resources only.
- With Docker running, use `test:native` and `test:firefox` to exercise the [same scenarios](test/Browser.cases.ts) on installed packages. These check shortcut delivery after background termination, frame and selection menus, popup interactions, picker navigation, the isolated clipboard and saved storage. The separate `toolbar` case in [lapel.tests.ts](lapel.tests.ts) counts simulated clipboard writes. See [browser tests](../../docs/browser-tests.md) for how to interpret each step.
