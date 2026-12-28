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
