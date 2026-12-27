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
