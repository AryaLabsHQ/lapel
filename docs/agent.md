# Diagnose an extension edit

Run these commands in a trusted extension project. The examples below use [Markdown It](../examples/markdown-it), with Bun dependencies installed from the repository root and [Chrome for Testing](tooling.md#develop-in-an-isolated-browser) installed locally. The same commands work in a separate project created with `bun lapel create`. Use IDs and layers from that project's inspection report.

## Find a command and its dependencies

```sh
bun lapel api --json
bun lapel api Browser.ContentScript --json
bun lapel inspect --json
bun lapel inspect --id Panel/CopyPage --json
```

The API catalog works without an extension. Look up the exact `symbol` to see its source file, TypeScript signature, an example, supported hosts, permission costs, common errors and applicable test helpers. Long inferred return types are omitted. The repository checks signatures and examples against the installed TypeScript compiler and public exports.

Inspection evaluates the extension plan and reads `lapel.tests.ts` if present. Keep module initialization and declarations free of side effects. They run with local process privileges. Full inspection gives the manifest, permission reasons, reachable nodes and available tests. Use `nodes[].id` for a focused report. Follow `uses` for direct calls, `dependencies` for indirect calls and `consumers` for callers. Missing source or schema names mean Lapel could not identify them uniquely. Test registration shows which checks an author associated with the resource. Only an execution receipt says what ran.

Use `bun lapel inspect --target firefox --json` and `bun lapel check --target firefox --changed --json` to review the [Firefox build](tooling.md#choose-a-browser) of Markdown It. Read the menu permission as `menus` on Firefox and `contextMenus` on Chrome. A registered Chrome test gives no evidence about an installed Firefox extension.

For [Safari](tooling.md#build-for-safari-on-macos), use `--target safari` with `inspect` and `check`. Inspect `omissions` for optional bindings and `nodes[].uses[].requiresUserGesture` for content clipboard writes. A content script can copy during a user gesture even when the manifest omits `clipboardWrite`.

### Inspect Chrome entries

From the [reading guide example](chrome.md), compare the declared grants with the compiled manifest.

```sh
bun lapel api Chrome.Worker --json
bun lapel api Chrome.ContentScript --json
bun lapel inspect --target chrome --json
bun lapel inspect --target chrome --id Panel/Refresh --json
bun lapel inspect --target chrome --id Visits/Status --json
bun lapel inspect --target chrome --id Visits/Route --json
```

In the full report, compare the worker’s `permissionReasons` and `hostPermissions` with the manifest. Expect explicit `webNavigation`, inferred `storage` and no `host_permissions`. Check `automatic.matches` and `automatic.runAt` on `Reader` against `manifest.content_scripts`. Then follow the calls in the focused reports.

- `Panel/Refresh` uses `Visits/Status` through `worker-rpc`. Follow `dependencies` to `StorageRecord/History/read` and its local key.
- On `Visits/Status`, `from` lists allowed resources. `callers` identifies the command that uses the action. Neither field establishes that a particular request passed the worker’s authorization check.
- `Visits/Route` listens to `webNavigation.onHistoryStateUpdated` and uses `Reader/Refresh` through `script-rpc`. The reader’s startup bindings appear under `Reader/start`.

## Edit with one browser

Start a disposable browser and leave the process running. Chrome and Firefox accept `--headless` to run without a window.

```sh
bun lapel dev --json
```

Wait for `loaded` with `stale: false`. From a second terminal, in the same directory, establish a baseline with `bun lapel check --changed --json`. Edit the extension and wait for a successful reload. Then run the checks you need.

```sh
bun lapel check --changed --json
bun lapel test --id Panel/CopyPage --layer story --json
bun lapel test --id Panel/CopyPage --layer scene --json
bun lapel test --id Panel/CopyPage --layer play --json
bun lapel test --id Panel/CopyPage --layer toolbar --json
bun lapel trace --last --json
```

Use `--target firefox` throughout for a [Firefox session](dev.md#develop-in-desktop-firefox). Firefox toolbar automation requires the [isolated runner](browser-tests.md#keep-native-input-isolated). You can also trigger a command by hand and [read the trace](trace.md).

For [Safari development](dev.md#safari), use `--target safari` throughout. In Markdown It, run `bun lapel test --target safari --id Panel/OpenShortcuts --layer play --json` to check the settings fallback. Verify that `session.loaded` matches the current revision after each reload. Stop dev before a clean verification. A successful Safari installation does not establish toolbar, shortcut, menu or clipboard behavior. Keep blocked scenarios visible in the report.

Each command except `api` also accepts an entry path, for example `bun lapel check examples/markdown-it/extension.ts --changed --json` from the repository root. Select the same entry for the [development session](dev.md). Use Ctrl+C to stop it.

### Read the change report

`check` evaluates the plan in a fresh process. With `--changed --json`, it can reuse the [accepted development plan](dev.md#reuse-the-accepted-plan) for matching sources. It skips TypeScript, bundling and tests. With `--changed` it compares content hashes against the previous successful check for this entry and target in `.lapel/`. Without a usable baseline, including on the first run, it reports the entire project. Running `check` without `--changed` also gives a full report and establishes a fresh baseline.

- `changed` lists added, edited and removed files relative to the entry directory.
- `resources.added` and `resources.removed` list declared IDs that entered or left the plan. `affected.actions` includes actions reached by changed shortcuts and menus, even if their implementation stayed the same.
- `coverage.missingChrome`, `coverage.missingFirefox` or `coverage.missingSafari` lists affected popup commands without an applicable toolbar fixture for the selected target. On Chrome, an installed scenario listing the command in `covers` or a legacy Chrome fixture also counts. Compare this list with the [actual command outcomes](journeys.md#interpret-the-evidence) after execution.
- `coverage.unverifiedTriggers` lists affected native shortcuts and menus that still need a real browser event. A toolbar fixture clicks a popup control. Use a browser scenario to check the actual shortcut or menu.
- `affected.ids` follows imports and resource dependencies back to callers in both the old and new plans. A helper can change callers even when its file also declares a resource. A changed file or extension entry without a known owner conservatively selects the whole plan. If the edit reaches the extension entry, the report also includes declarations without a unique source file, such as private or re-exported commands. A standalone test importing a resource does not widen an edit to unrelated commands. `affected.tests` lists current registrations to rerun. Editing `lapel.tests.ts` selects every registered case.
- For a worker action, look at its `handler` when present. An edit to an isolated handler can select that action and its callers. Shared exports or an inline authorization policy can widen selection to other operations on the host. If a registered test imports the worker through a fixture, `affected.ids` can include the test's resource even when only the test depends on the edited handler.
- `affected.permissions` names permissions used by affected resources. `permissions.added` and `permissions.removed` describe changes to the requested permission set.
- For Chrome, review `hostPermissions.added` and `hostPermissions.removed` separately. Changing the paths in `automatic.matches` can expand where code runs without changing either list. Check [worker and script coverage](verification.md#verify-every-declared-target) for affected entries.
- If a session directory exists, a full `check` can fall back to an independent plan only after verifying that the directory is private to the current user and the socket is missing or refuses the connection. In that case it returns `session: null` with a `sessionDiagnostic`. An untrusted endpoint, a timeout or an invalid reply fails the check. `check --changed` requires a working connection when a session directory exists. With a session, compare `revision` with `session.accepted`. A test-only edit can leave `session.loaded` at the earlier revision installed in the browser. A stale session or a failed check leaves the previous successful baseline intact.

Revisions hash project files including tests and distributable public assets. The scan skips hidden files, dependency and generated output directories, generated ZIPs, coverage, test results and TypeScript build caches. The scan follows module aliases that Bun resolves inside the project. It also tracks literal relative module imports and local CSS `@import` paths ending in `.css` outside the project, including explicit relative script and style paths.

For linked packages declared in the enclosing workspace, the scan follows imported package exports, including subpaths and browser conditions. It also checks package imports, browser remaps and paths in each reached package’s own tsconfig.json. For example, an import of `@example/shared/policy` can select a changed helper in `../../packages/shared` and the tests for its callers. The development watcher uses those inputs too. No extra relative import is needed.

Keep entries under the project whenever possible. A resolved entry outside the snapshot fails validation. If you change installed packages, environment variables, external aliases, inherited TypeScript configuration, plugin-generated imports or runtime-loaded files, restart development and run clean verification. Those inputs can escape a source scan.

### Rerun an installed Chrome check

Run `bun lapel test --changed --visual --json` to select [affected installed scenarios](visual.md#select-installed-scenarios). To focus on a command, run `bun lapel test --id Panel/Save --layer browser --offline --json`. If a step fails, use the [failure report](diagnostics.md) and supply the same fixture ZIP and baseline options for the rerun. Finish with [full offline verification](offline.md).

### Register tests

Export an array of cases from `lapel.tests.ts` in the entry directory. Reference a project file with `import.meta.url` and supply a scoped Effect for a story, scene, play or worker case. For a toolbar case, describe a local fixture, popup control and expected visible text. See the [Markdown It registrations](../examples/markdown-it/lapel.tests.ts) for UI and installed examples.

By default, local cases, toolbar fixtures and browser scenarios apply to all targets. For a case that needs a resource declared only on Firefox, use `Test.forTargets(["firefox"], Test.play("Panel/Copy", import.meta.url, play))` with `import * as Test from "@lapeljs/core/testing"`. Inspection and checks count only applicable cases. An unknown resource ID still fails validation on a target the case names. The legacy `Test.chrome` registration and `--layer chrome` apply only to Chrome.

A Story checks model transitions and issued commands. An HTML Scene checks how controls respond and what they render. An HTML Play runs the commands with test services and checks their effects. The author supplies those Effects and chooses the layer.

Use `Test.worker` from `@lapeljs/core/testing` to register a [local worker case](chrome.md#test-a-lost-reply). Run it with `bun lapel test --id Visits/Status --layer worker --json`. `BrowserTest.worker` from `@lapeljs/core/browser/testing` supplies a simulated worker inside a case.

Use `Test.toolbar` with `--layer toolbar` for a popup interaction on Chrome or Firefox. A focused run drives the installed popup in the development session with a fresh fixture document and cleared extension storage. Its clipboard fixture counts attempted writes. Use the `browser` layer to check the resulting text on a private system clipboard.

A [browser scenario](browser-tests.md) runs a scoped Effect against a fresh installation. Ask for the services the scenario needs. For a keyboard command, press its assigned shortcut and assert what changed. From a configured Linux host, run the relevant cases by ID.

```sh
bun lapel test --id copy-as-markdown --layer browser --json
```

Read `layer`, `id`, `revision`, `attempted`, `passed`, `failed` and `stale` together. Check individual steps for the input method. A missing selection, blocked operation, failed case or stale run exits nonzero.

## Consume the result

With `--json`, read one JSON object from stdout, or one object per line for the development stream. Check `schemaVersion` (currently 1), `command` and `ok`. An unsuccessful command exits nonzero. Development can recover after an unsuccessful event. Diagnostic fields include `phase`, `code`, `message` and `next`, plus source, resource, field, binding or host information when known. Treat `next` as guidance. Do not automatically retry a side effect.

Keep secrets out of declared names, source filenames and manifest metadata. Inspection includes public extension metadata. The machine reports omit project console output and exception causes. For details available only on the local machine, run `bun lapel inspect` without JSON.

Use [verification](verification.md) to compare with a pinned Git base. Review the affected registrations and required browser observations first. Run the changed cases, then verify the complete production package.

```sh
bun lapel verify --changed --base origin/main --plan --json
bun lapel verify --changed --base origin/main --json
bun lapel verify --clean --json
```
