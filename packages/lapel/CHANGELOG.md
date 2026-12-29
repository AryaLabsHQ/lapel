## @lapeljs/core@0.7.0

### Start reading storage before the page mounts

Declare the storage a popup or new tab needs at startup. Lapel can begin preparing it while the page loads and reuse the result when the app opens the resource. Documents still go through validation and recovery before editing begins.

### Measure extension startup in Chromium

Use `lapel benchmark` to measure how long a page takes to become usable. Choose a readiness check that reflects what someone can do, then compare repeated runs and set a budget for regressions.

### Choose when a content script starts

Run a small check before starting the full script. An extension can skip pages it cannot handle or wait for the first shortcut before starting its interface.

### Move work off the startup path

Load a feature when someone opens it, or send expensive computation to a dedicated worker. Lapel packages the local modules with your extension and checks worker requests and replies against their schemas.

## @lapeljs/core@0.6.0

### Keep edits when a popup or tab closes

Use `Browser.Storage.preferences` to save individual settings and follow changes from other pages. A refused write keeps the edit visible for retry and can identify a storage limit. Use `Browser.Storage.document` for a local note that needs recovery after closing a tab. When two tabs edit the same note, the application can offer both versions and let the user resolve the conflict.

### Verify what happened after an interaction

Name the command behind a click and check its result. Use `lapel verify --strict` to catch missing evidence. Test a refused write, a closed tab or a browser restart in Chrome. Mount an overlay in a local fixture or give a browser scenario a JSON response.

### Run browser checks offline

Run `lapel verify --offline --target firefox` to exercise Firefox in Docker. Use `lapel browsers list` to inspect Lapel images and `lapel browsers prune` to preview cleanup. Run `lapel verify --local` for the checks available on your machine.

### Inspect permissions and package size

Declare Chrome permissions without adding a background worker. Use `lapel size` to find large inputs in an extension bundle. ZIP filenames now include the manifest version before the hash. Scripts that match the old filename should read `path` from `lapel zip --json`.

## @lapeljs/core@0.5.0

### Replace the new tab page

Declare `Chrome.NewTab` and build it with the same commands and components as a popup. An extension with only a new tab has no `action`, popup or background worker in the manifest. Test it locally with `BrowserTest.newTab` or drive several tabs in Chrome with the `BrowserTest.NewTab` service.

### Run on every page or in the page's own world

Automatic scripts and overlays accept `<all_urls>`, `*://*/*` and `file:///*` with a `broadAccess` reason. `lapel check` lists added and removed patterns under `contentMatches`. An overlay can `prepare` its props, decline a page or take the place of its content. Set `world: "main"` to run one Effect in the page's world. It gets no bindings, storage or messaging and needs Chrome 111.

### Sync settings and follow changes

`Browser.Storage` and `Browser.Storage.record` accept `area: "sync"`. Use `Browser.Storage.collection` for keys chosen at run time. Bind `remove` and `changes`, and list a stream under a command table's `subscriptions` to follow it while the page is open. Two declarations can no longer claim the same key in one area.

### Send a menu action to the top page

Set `frame: "top"` on `Browser.ContextMenu` to run its action in the top-level page when someone clicks inside an embedded frame. The clicked frame stays the default.

### Script builds and test more storage

`lapel build` and `lapel zip` accept `--json`. The ZIP result includes its path, size and SHA-256. Standard browser scenarios can seed and check raw storage in Chrome and Firefox, and Firefox now matches Chrome's popup assertions.

### Follow linked packages and packed releases

`lapel dev`, `check` and `verify` see edits to packages linked through `pnpm-workspace.yaml`. Offline verification installs a packed or local copy of Lapel again.

### Check popup and content UI lifetimes with Effect TSRS

Lapel now marks the final wait in popup and content UI handlers as terminal. This resolves Effect's missing return diagnostic when checking the source. The handlers still stay mounted until interrupted.

## @lapeljs/core@0.4.0

### Follow an action from the popup to the worker

Bind an Effect service method with `Chrome.Worker.action`. Use `lapel explain <id>` to find declarations, handlers, dependencies and matching tests. Unresolved links stay visible.

### Start and verify an extension

Choose `minimal`, `popup` or `complete` with `create-lapel --template`. Run `lapel doctor` to check prerequisites and `lapel verify --smart` while editing. Verification reports show the selection, evidence, remaining gaps and rerun instructions. Use a full clean run for releases.

### Test Chrome recovery paths

Exercise failures and recovery in isolated installed Chrome scenarios. Unexpected extension exceptions surface in test results without including raw browser error messages.

### Use Lapel under MIT

The package now includes the MIT license.

## @lapeljs/core@0.3.0

### Test the installed Chrome extension

Run `bun lapel verify --offline` with Docker to check the production ZIP in an isolated Chrome profile. Exercise toolbar and overlay controls by role, verify what changed after a command, and compare screenshots against reviewed PNGs. Compose synthetic responses, route changes, permission changes and worker restarts in one scenario.

### Find the failing step and rerun it

Use `bun lapel test --changed --visual --json` to run affected installed scenarios. Failures include the operation and a focused rerun command. Request local diagnostic screenshots with `--capture-failures --artifacts test-results/debug`. The development session now accepts test-only edits without reloading the extension.

### Keep Effect UI in sync with the worker

Use `Panel.command` to map a browser reply to a message. On `Chrome.Popup`, pair `Panel.query` with `Panel.mutation` to refresh a read after a write and keep older replies from replacing new state. Use `Browser.Storage.persistent` for preferences that need a safe initial value, a shared first read and ordered writes across callbacks.

## @lapeljs/core@0.2.0

### Verify installed Chrome extensions across upgrades

Run a browser scenario against synthetic pages in offline Chrome. Upgrade a pinned previous ZIP in place, check the installed identity and compare local storage without exposing stored values. Exercise a cold worker, check automatic script execution and assert typed replies from the popup or a page.

### Select and verify the operations a scenario covers

Use `covers` to find an installed test by worker action or script. Inspection and changed-file planning show the registered tests. Check a successful result or a declared error from an authorized caller. Verification keeps each case’s evidence when another case fails and identifies operations that still lack browser evidence.

## @lapeljs/core@0.1.0

### Connect Chrome workers, popups and automatic scripts

Declare worker actions with typed payloads, results, errors and allowed callers. Bind actions directly in Effect UI commands and content scripts, share a scoped worker Layer across Chrome events, and send commands to an existing document. Inspect the resulting graph and exercise failures with the worker test layer and controlled fixtures.

### Mount Effect UI and preserve existing storage

Mount an Effect UI component in a shadow root, follow page navigation and release resources when the document or extension changes. Read and patch schema-checked storage records without changing existing keys.

### Track changes across workspaces

Development reloads and changed-file checks now follow imported workspace packages and their exports.

## @lapeljs/core@0.0.1

### Build Manifest V3 browser extensions with Bun and Effect

Declare extension resources, connect actions to browser events and build with the Lapel CLI. Inspect the generated permissions and run browser tests against the packaged extension.
