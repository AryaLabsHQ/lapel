# Port a WXT extension to Lapel

Use Markdown It to follow one user action from the toolbar to the page and back. This example runs locally in Chrome MV3. It reimplements the behavior of [Saatvik Arya’s Markdown It 1.1.0](https://github.com/aryasaatvik/markdown-it/tree/02f650276457c9bdb1d5897b01fd8905acdf2e6e/apps/extension) with a new interface and icons. You can build it without that repository.

## Quickstart

From the Lapel workspace root, use the Bun version in `.bun-version`. Install the matching Chrome for Testing binary before the first development run.

```sh
bun install --frozen-lockfile
bunx playwright@1.66.1 install --no-shell chromium
bun lapel inspect examples/markdown-it/extension.ts
bun lapel dev examples/markdown-it/extension.ts
```

In the disposable browser, visit an ordinary HTTPS page. Open **Markdown It** from the extensions menu.

- Choose **Copy page** to put the main content on the clipboard and preview the Markdown. The shortcut shown in the popup and the page’s right-click menu also copy the page.
- Highlight text and right-click **Copy Selection as Markdown** to keep inline formatting.
- Choose **Pick element**, then click a heading or use the up and down arrows and Enter. Clicking a syntax token copies its whole code block. Escape cancels.
- Reopen the popup to **Copy again** or **Download** the latest clip as a Markdown file.

Chrome blocks injection on internal pages and can deny access to embedded frames. The picker operates in the top document. In-page copying needs a focused, secure page. Only the latest clip is saved locally, including its source URL. Stop the development session before building in the same directory.

## Map the existing behavior

For each WXT entrypoint, record the trigger, the browser context that owns the operation, and what the user sees on success and failure. Check the code against a fixture. For example, the original extension declares a GitHub Flavored Markdown plugin but leaves it disabled. The [converter](src/Markdown.ts) uses Turndown directly and the [fixtures](test/Markdown.test.ts) pin the resulting Markdown.

| Trigger                        | Where the work runs                                                                                | Observable result                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Shortcut or page menu          | The worker dispatches `CopyPage` to the event target. The content script calls `ReadPage` locally. | Page Markdown includes the title, source and capture time. The page confirms the copy.         |
| Selection menu                 | `CopySelection` clones the live selection range in the clicked frame.                              | Inline formatting survives without a page header. A lost selection leaves the clipboard alone. |
| Popup **Copy page**            | The popup calls `ReadPage` and writes the result while it has focus.                               | Copy and preview agree. A restricted tab produces an error and preserves the previous clip.    |
| Popup **Pick element**         | `StartPicker` mounts a document-owned overlay. The popup closes once mounting succeeds.            | Choosing a link copies it without navigating. Canceling removes the overlay and listeners.     |
| **Copy again** or **Download** | The popup uses the displayed clip.                                                                 | No page access or reconversion is needed.                                                      |

## Map message handlers to contracts

For a new port, start with the [runtime guide](../../docs/runtime.md). Declare each content action in the script’s `actions` table with `Action.make`. Give data that crosses the boundary a schema. Keep live values such as a selection range inside the page handler. Use the same reference, such as `Page.ReadPage`, in the popup and in another handler’s `uses`. The popup gets a call to the targeted document. A sibling handler calls it locally.

Move shared work such as copying and saving into a `Binding.make` declaration. Each host resolves the binding’s dependencies in its own context, so a clipboard write runs where the user has focus. A shortcut or menu can target `Page.CopyPage` directly. The [shortcut](../shortcut/extension.ts) shows how to connect the trigger without importing its implementation.

## Move one route at a time

1. **Create a separate project.** Run `bun lapel create ../my-port` from the Lapel root with a new or empty destination. Install dependencies in that project. The starter points at the local framework. Keep the WXT project available to compare behavior. Inventory unsupported targets before replacing any entrypoint, especially persistent scripts, Firefox builds and store submission.
2. **Declare the roots.** In [extension.ts](extension.ts), `Extension.make` collects the command, two context menus and popup. The command and page menu point to the same action. Lapel generates the manifest, installs listeners and routes events. Use the event tab and frame. The page can change before injection. Once Chrome returns an injected document ID, Lapel targets that document and fails if it disappears.
3. **Separate contracts from implementations.** [Contracts.ts](src/Contracts.ts) names the isolated, on-demand content script and defines the shared action schemas. [Page.ts](src/Page.ts) exports one named implementation per contract. Use `Chrome.client(readPage)` in the popup and `Action.local(ReadPage)` in a sibling content action. This replaces the message map, sender wrappers, unchecked casts and receiver switch. The popup can import a contract without pulling in the converter.
4. **Acquire capabilities during setup.** Yield bindings such as `Chrome.Clipboard.write` inside setup. Call the returned functions inside the event handler. Bun evaluates declarations while planning, so keep DOM access and browser-only dependencies out of module initialization. [Panel.ts](src/popup/Panel.ts) imports its [view](src/popup/view.ts) when the popup mounts. The view imports CSS and the UI SDK button component. Put packaged icons in `public/` and reference their output paths in the metadata.
5. **Give long-lived UI a document scope.** In [Overlay.ts](src/Overlay.ts), the picker listens for trusted input in the page. The `Chrome.ContentUI` session owns its shadow root and a scoped Effect fiber waits for the choice. The picker removes its listeners before copying. Dismissal, replacement and page teardown close the session even if the popup has gone away.
6. **Make side effects explicit.** Both focused hosts write the clipboard first and then save one versioned `lastClip` with [the same schema](src/Clip.ts). If storage is full, show a warning and keep the previous saved value. Never retry an uncertain write. The stored clip includes the source URL and page contents. This separate example starts empty. For a real in-place upgrade, inventory existing keys and prove the migration on a copy of the old data before switching.

## Review the result

```sh
bun lapel inspect examples/markdown-it/extension.ts --json
bun test examples/markdown-it/test
bun lapel build examples/markdown-it/extension.ts
bun run test:markdown
bun lapel zip examples/markdown-it/extension.ts
```

- Check the plan for `activeTab`, `scripting`, `contextMenus`, `clipboardWrite` and `storage`. Follow each reason back to its caller. The example injects only on demand and has no broad host permission.
- Check the shortcut displayed by Chrome. The example suggests Ctrl+Shift+Y and Command+Shift+M on macOS. Chrome can leave a conflicting shortcut unassigned. The shortcut control opens Chrome’s configuration page.
- Use the workspace’s browser-test prerequisites for `bun run test:markdown`. It creates a fresh ZIP, extracts it and runs Chrome against the extracted files. Exercise both empty and saved states. Test a denied tab, a canceled picker and a second copy on the same page.
- Inspect `examples/markdown-it/dist/` and the adjacent ZIP. Expect a root manifest, a worker, one content script, the popup HTML, JavaScript and CSS, and four icons. Packaging ends locally.
