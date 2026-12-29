# Browser support

Lapel builds Manifest V3 extensions for desktop browsers. Choose a target by the APIs your extension needs and the behavior you can verify on that browser. The version floors below come from the generated manifests. A floor alone says nothing about the browser version used in a particular test.

## Authoring and packaging

| Capability                                                        | Chrome 106+                  | Firefox 153+                           | Safari 27+ on macOS          |
| ----------------------------------------------------------------- | ---------------------------- | -------------------------------------- | ---------------------------- |
| Target declaration                                                | `Chrome.Target()` (default)  | `Firefox.Target({ id })`               | `Safari.Target()`            |
| Background for shortcuts and menus                                | Service worker               | Event page                             | Event page                   |
| On-demand scripts, popups, local storage and on-demand page UI    | Yes                          | Yes                                    | Yes                          |
| Shortcut or menu delivery to a page                               | Message to injected document | Message to injected document           | Action runs during injection |
| Menu permission                                                   | `contextMenus`               | `menus`                                | `contextMenus`               |
| Open keyboard shortcut settings from a popup                      | Yes                          | Yes                                    | Omit the binding             |
| ChromeOS shortcut suggestion                                      | Yes                          | No                                     | No                           |
| Clipboard writes from content                                     | `clipboardWrite`             | `clipboardWrite`                       | Requires a user gesture      |
| Explicit worker, worker actions and automatic scripts or overlays | Yes                          | No                                     | No                           |
| Popup queries and mutations backed by worker actions              | Yes                          | No                                     | No                           |
| New tab page                                                      | Yes                          | No                                     | No                           |
| Compute worker called from a popup or new tab                     | Yes                          | Yes                                    | No                           |
| Popup and new tab modules loaded on demand                        | Separate files               | Separate files                         | Kept in the page’s script    |
| Script in the page’s world                                        | Yes, from Chrome 111         | No                                     | No                           |
| Default build directory                                           | `dist/`                      | `dist-firefox/`                        | `dist-safari/`               |
| ZIP                                                               | Unsigned extension           | Requires a data collection declaration | Unsigned web extension files |

Use `@lapeljs/core/browser` for [shared declarations](runtime.md). A shortcut can invoke an on-demand page action on all three browsers. A [Chrome worker](chrome.md) that listens for navigation and updates an already running script needs a Chrome-specific declaration. A Firefox or Safari event page handles Lapel's generated listeners but cannot host a `Chrome.Worker`.

[Declare the targets](tooling.md#choose-a-browser) in `Extension.make`. Leaving out `targets` declares Chrome alone. Omitting `--target` selects Chrome even when the extension declares a different browser. In a trusted project that declares all three, compare the plans before building.

```sh
bun lapel inspect --target chrome --json
bun lapel inspect --target firefox --json
bun lapel inspect --target safari --json
```

Review permissions, host access and automatic script matches separately. An edit can widen the set of pages that run a script without adding a permission. `check` lists those edits under `contentMatches`. For an unsupported requirement, look for `LAPEL_TARGET_UNSUPPORTED`. For an optional feature, inspect `omissions`.

- Use [`Browser.matchCapability` or `Browser.whenSupported`](tooling.md#share-resources-and-handle-differences) to select a root declaration or omit it. A guarded binding in `uses` also checks the host. Handle `undefined` when the operation is unavailable there.
- On Firefox, choose a stable add-on ID and describe your extension's data practices in `dataCollection` before packaging. Check for reserved shortcuts on each OS.
- On Safari, a message from a popup cannot transfer a clipboard gesture to a page. Write from the focused popup or use a shortcut or menu that runs the action during injection. See the [Safari setup](tooling.md#build-for-safari-on-macos) for temporary installation. Lapel leaves app packaging, signing and distribution to you.

## Development and verification

| Check                                                                       | Chrome                        | Firefox                    | Safari on macOS              |
| --------------------------------------------------------------------------- | ----------------------------- | -------------------------- | ---------------------------- |
| Local Story, Scene, Play and Worker cases                                   | Simulated                     | Simulated where applicable | Simulated where applicable   |
| Install and reload in `dev`                                                 | Chrome for Testing            | Temporary Firefox profile  | Visible SafariDriver session |
| Headless development                                                        | Yes                           | Yes                        | No                           |
| Automated toolbar fixture                                                   | Installed popup               | Isolated Linux runner      | Blocked                      |
| Shortcut, menu and system clipboard scenarios                               | Isolated Linux display        | Isolated Linux runner      | Blocked                      |
| Offline `installation` scenarios, including upgrades                        | Yes                           | No                         | No                           |
| [Uncaught extension errors in browser and toolbar tests](browser-errors.md) | Observed by the Chrome driver | No                         | No                           |

Use [doctor](doctor.md) to check prerequisites and [dev](dev.md) to work in a disposable browser. For automated input, use the [isolated browser runner](browser-tests.md#keep-native-input-isolated). A toolbar fixture can count clipboard attempts. To check the resulting text, read the isolated system clipboard in a browser scenario.

[Verify each declared target](verification.md#verify-every-declared-target) and read the receipts for the current revision. Check the input method and the observed result together. In Chrome, a [command journey](journeys.md) can associate an input with a changed value. Use an [offline installation scenario](installed.md) to check an upgrade against a pinned previous ZIP.

A SafariDriver installation confirms that Safari accepted the package. It cannot establish that a toolbar control, shortcut or menu worked. Keep those scenarios blocked in the report. [WebKit checks](safari-verification.md#check-webkit-behavior-separately) run in a separate host and earn no Safari verification credit.

## API policy before 1.0

**Supported.** Use the documented exports of `@lapeljs/core` and its public subpaths, the CLI commands and flags in the installed help, and documented fields in versioned JSON reports. Support depends on the target and host above. We aim to preserve these contracts in patch releases. A minor release can require changes to extension code or automation.

**Experimental.** Features marked experimental can change in a patch release. In particular, avoid depending on how Lapel infers a source location or chooses a subset of tests. Review `unknowns` in an explanation and the selected scope in a verification report.

**Internal.** Generated bundle structure, browser driver protocols, cache files and deep imports into `src/` are outside the public API. Use diagnostic codes and `schemaVersion` in automation instead of matching error text.

Pin Lapel and Effect in your project. On upgrade, read the package changelog, run `bun lapel api --json` to check the installed versions and signatures, then typecheck and verify each target. Review permission changes before distributing the new build.
