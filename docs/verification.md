# Verify extension behavior

From a trusted project, plan the checks for an edit, then run them against a fresh production package.

```sh
bun lapel verify --smart --plan --json
bun lapel verify --smart --json
```

**Before releasing, run `bun lapel verify --all --clean --json`** with the required browser environments. For installed Chrome scenarios, use `bun lapel verify --clean --offline --json` with the required fixtures. A smart run helps during development. Even when it selects every test, keep the explicit full run as your release check.

## Choose checks for an edit

`--smart` compares the current project, including untracked sources, with local `HEAD`. To include changes you’ve already committed, pass `--smart --base origin/main` or another local commit. Lapel uses both resource graphs to follow edits to callers, registered tests and browser scenarios that cover them. It keeps entire groups together by owner and layer. It never runs standalone Bun tests. Run those separately.

Read `selection.mode` for the requested strategy, `selection.base` for the requested ref and `selection.commit` for the resolved commit when available. Each browser reports its own `selection.scope` and, for smart runs, `selection.reason`. For example, a popup test edit can select only the affected groups. A stylesheet edit selects all groups because it can change several views. The Git delta remains in `plan.changed` when available.

Lapel selects the full suite when the base or graph is unavailable, the Git inventory is unsupported, nothing changed or no affected tests could be identified. It also widens the selection for permission changes, affected storage or automatic scripts, removed resources and external offline inputs such as previous ZIPs or screenshot baselines. Smart selection changes only which checks run. The same package, driver, isolation and evidence requirements apply.

For a strict Git comparison, use `--changed`. A missing base blocks this mode, and an unchanged project selects no cases.

```sh
bun lapel verify --changed --base origin/main --plan --json
bun lapel verify --changed --base origin/main --json
```

Use a local Git ref or commit that exists in this checkout. For work on top of a local commit, `--base HEAD` includes edits and untracked project sources. Run from the entry directory or pass the definition after `verify`. A Chrome or Firefox development session can stay open. Stop Safari development before verifying Safari. See [browser scenarios](browser-tests.md) for native input requirements and the Docker command for Markdown It.

For [installed Chrome scenarios](installed.md), run `bun lapel verify --offline --json` with the [local Docker runner](offline.md). Use [focused visual tests](visual.md) during development and verify the full ZIP before shipping.

## Verify every declared target

Verification defaults to Chrome. Use `--target` for one browser or `--all` for every declared target. In [Markdown It](../examples/markdown-it/extension.ts), `--all --plan` covers Chrome, Firefox and Safari without starting a browser. Execution runs each check on the current host unless you [provide a runner](#verify-on-prepared-runners).

On Linux, Chrome and Firefox can pass while Safari reports `blocked` with `LAPEL_DRIVER_UNAVAILABLE`. On a [prepared Mac](dev.md#safari), `checks.safari: "passed"` means SafariDriver accepted the extracted production package. Story, Scene, Play and Worker receipts count as simulated. Toolbar and browser scenarios remain blocked with no native input evidence. Read each target’s result even when the aggregate exits nonzero.

```sh
bun lapel verify --all --changed --base HEAD --plan --json
bun lapel verify --all --changed --base HEAD --json
bun lapel verify --all --clean --json
```

Running `bun lapel verify --all` is shorthand for `bun lapel verify --all --clean`. Choose either `--all` or `--target`. Lapel runs the targets in sequence. Start with the overall `status`, `revision` and `targets`. Read each entry in `results` as a separate verification report, including its own diagnostics, browser version, archive digest and receipts. A change to the source, target declarations or Git base during the run invalidates the set. Only a passed result for every declared browser completes the check.

If `--all` stops before checking a browser, look for a top-level `code` and `next` or an empty `results` array with `diagnostics`. Top-level diagnostics cover the whole run and can be empty even when a browser is blocked. Read `results[].diagnostics` for each target’s blocker. To summarize a saved `--all --json` report, run

```sh
jq 'if .code then {code, phase, next} else (., .results[]?) | {target: (.target // "all"), status, codes: [.diagnostics[]?.code]} end' report.json
```

In each plan, `plan.coverage.missingBrowser` lists affected popup commands without a matching browser registration. `plan.coverage.unverifiedTriggers` lists affected shortcuts or menus missing a browser scenario. Empty lists describe registration coverage only. Check the executed result’s `status` and `evidence` before claiming a pass.

For [Chrome workers and automatic scripts](chrome.md), compare `plan.hostPermissions.reasons.before` and `after` alongside API permissions. A missing base graph gives `null` for the host deltas. Before execution, `plan.coverage` lists affected entries in `unverifiedEntries`, worker actions in `unverifiedActions` and Chrome UI commands in `unverifiedCommands`.

Use an [installed scenario](installed.md) to verify these operations in offline Chrome. A test can declare several resources in `covers`. Each declaration needs an observed result on the current package. After execution, look for `VerifyUnverifiedEntries`, `VerifyUnverifiedActions` and `VerifyUnverifiedCommands` in the diagnostics. These gaps can remain after the selected cases pass. A [command journey](journeys.md) needs a named input and a changed result. An automatic query can still appear here even when a test confirms its output. A direct action reply checks the caller and result. Verifying cold startup also requires terminating the worker and observing it wake after a single trigger.

To exercise these commands on a disposable Markdown It copy, run `bun run test:firefox` at the repository root. The Linux runner checks that Safari is blocked alongside two passing browsers. It then limits the disposable copy to Chrome and Firefox to verify a clean run and a real source edit against a temporary Git baseline.

## Check what a command did

A passing toolbar interaction can leave a command unverified. Name the command in the scenario's `covers` list and on the input that runs it. Then observe a change that matters to the user. For example, start with a different clipboard value and check the converted text.

```ts
yield* popup.click(".actions .primary", { command: Commands.Convert })
yield* clipboard.expectText("# Trail", { contains: true })
```

If the page restores a draft when it opens, declare `automatic: true` on the restore command. Cover that command in a case that checks the restored text before the first input. A click later in the scenario could otherwise hide a broken restore.

Subscriptions already count as automatic. Include the subscription in `covers`, seed a value the page would never show by default, then open the popup and check the displayed value. Finding the settings panel alone cannot prove it read storage. If an overlay also reads settings during preparation, change a setting again while the overlay stays open and check the new value.

When a popup starts a picker on the active page, check that the picker is absent **after opening the popup** and before clicking. Check its presence again after the click. This distinguishes a change caused by the click from one caused by opening the popup. For a button that opens keyboard settings, use `yield* popup.expectShortcutSettings()` after its named click.

Use `bun lapel verify --strict --json` when a gap should fail the run. Look for the resource ID, reason and focused rerun in the report. Check automatic commands separately from interactions. For pages that write to storage, exercise the [close and refusal paths](browser-tests.md#test-an-edit-at-the-end-of-a-page). A saved indicator alone cannot prove that a value survived closing the page.

To see which checks you can run on the current machine, use `bun lapel verify --local --json`. When the report says `partial`, read `skipped` and run the missing cases in the environment each one requires.

## Verify on prepared runners

Use `--runner` to give a trusted executable responsibility for reaching isolated browsers. Prepare the project once, then copy the same inputs to the coordinator and each runner. Match every file in the source inventory, including untracked files, `package.json`, the lockfile and any local package tarballs. Install matching dependencies on each machine.

If you follow the [standalone Docker setup](browser-tests.md#run-your-own-project-in-docker), use the prepared project **after** `bun add` as the coordinator. The command changes the dependency manifest and lockfile. Include the Lapel tarball in both copies. The standalone example's final command runs a local check inside the container. For a coordinated check, run these commands on the coordinator instead.

```sh
bun lapel verify --all --runner /absolute/path/to/adapter --json
bun lapel verify --target firefox --changed --base HEAD --runner /absolute/path/to/adapter --json
```

Lapel calls the executable once per target with the target name as its only argument. It starts in `/` with `PATH=/usr/bin:/bin`. Use absolute executable paths in the adapter. Forward stdin to `bun lapel verify-runner [entry]` in the prepared project. Forward only its stdout and exit status back to Lapel. Keep logs on stderr. The adapter owns isolation, project preparation and teardown. `--plan` never calls the adapter. See the [Safari verification guide](safari-verification.md) for an adapter spanning Linux and macOS.

The coordinator typechecks, builds and selects tests, including any Git comparison. Each job carries a fresh ID, digests of inputs and an ordered list of catalog indexes. It sends no project source or credentials. The runner checks the declared targets, source revision, inspected graph, permissions, tests, Bun version, Lapel source and nearest lockfile against the request. It independently builds and checks the same production ZIP before installing it. Chrome and Firefox jobs require Linux. Safari jobs require macOS and Safari 27 or later. The runner needs no Git history. Keep dependencies identical even if the project has no lockfile.

The runner returns raw receipts. For Safari it can report installation and simulated tests. It must report toolbar and browser interactions as blocked with no observed steps. A separate WebKit report cannot satisfy those checks. The coordinator checks the receipts’ identity, order and operations and computes the grades and verdict locally. A job ID protects against accidental replay. The adapter and runner remain trusted and could fabricate observations. Use only a runner you control.

A `VerifyRunnerMismatch` diagnostic blocks only the named target when the coordinator's inputs are stable. Check `field` for the mismatched revision, target, declarations, Bun version, Lapel source, lockfile, inspection or archive. An inspection covers the graph, permissions and test catalog. Refresh the affected runner and repeat the command with `--runner`. A change on the coordinator invalidates the whole set.

For a failure reported by a worker, `phase` describes the worker’s operation. The coordinator can report `checks.inputs` and `checks.build` as `passed` while recording the worker failure under `checks[target]`.

A `VerifyRunnerInputs` error means the Lapel package or lockfile could not be read. `VerifyRunnerBuild` identifies a worker ZIP failure, and `VerifyRunnerReceipt` means the worker rejected its own observations. Inspect the isolated session before repeating a failed check with `--runner`. The coordinator constructs the advice from a fixed set of codes and never forwards worker error text.

The exchange accepts one JSON request up to 64 KiB and one JSON reply up to 1 MiB within three minutes. Exit zero means the runner returned a structured result, including a possible failure. A malformed reply, unexpected stdout, nonzero exit or timeout fails verification. Lapel discards stderr and never retries a job or falls back to a local browser.

For a job with installed scenarios, the runner budgets 150 seconds for preparation and browser cases. Each case can use the remaining time after reserving up to five seconds for each later case. When time runs short, the remaining cases share it equally. The scenario process has a 90-second limit for installed cases and a 30-second limit for ordinary ones. An expired budget prevents further browser cases from starting.

A crash or timeout fails that case and preserves completed observations. Look for the outstanding operation in `failedStep`, or `effect` when no step was pending. Ordinary Chrome cases share a profile. If setup, an operation or cleanup stalls for 12 seconds, Lapel closes that profile and fails further attempts to use it. Installed cases can still run in their own profiles. The adapter deadline applies to the entire exchange, including setup and teardown.

Handle `SIGTERM` in the adapter and release its isolated job before exiting. On interruption or protocol failure Lapel gives the adapter two seconds to shut down before sending `SIGKILL`. Set an independent hard deadline on the worker in case the adapter or coordinator disappears. Inspect the isolated session before repeating an interrupted action.

## Read a result

Read `status` before treating any result as proof. A successful plan exits zero with `ok: true` and `status: "planned"`. Planning evaluates your current project and its test declarations. It does not typecheck, package, start a browser or run the cases.

| Status       | What to do                                                                                                             |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `planned`    | Review `plan.changed`, `plan.affected`, permission reasons and `required`. Run again without `--plan` to execute.      |
| `passed`     | Check the scope, evidence grades and browser version. A changed run covers the selected cases only.                    |
| `incomplete` | Inspect `diagnostics`. Add the missing registration or observed outcome. An empty selection cannot establish behavior. |
| `blocked`    | Supply the unavailable browser, isolated display or Git base named in the diagnostic.                                  |
| `failed`     | Start with the failed phase and resource. Use a focused test to reproduce the problem.                                 |
| `stale`      | The inputs changed. Discard the receipts and rerun against stable sources and the intended base.                       |

The last four states exit nonzero. Diagnostic entries identify a failure or limitation, its phase and the next action. Project logs and exception causes stay out of machine output. Never replay an ambiguous user-facing action automatically.

For Safari, `VerifySafariFrameMenu` in a plan or result lists affected context menus in `related`. With `activeTab` alone a menu may appear on the main page and be absent from an embedded document. This advisory leaves the verdict unchanged. Check each frame separately without expanding the extension’s permissions.

For example, adding a keyboard command that calls an existing action creates a new obligation. A successful popup check still leaves the keyboard command unverified. Look for its ID in `plan.coverage.unverifiedTriggers` and `required`. Register a [shortcut scenario](browser-tests.md) that uses the new command and checks the resulting change. A registration can close a planning gap. Only an observed result can close the execution gap.

Each entry under `receipts` records a test group. Its `proof` links the run to the target, browser version, source revision, catalog digest, ZIP digest and Git base. Read individual scenario steps to distinguish an OS key from browser automation or a simulated interaction. The `evidence` array records which required trigger and subsequent outcome matched. A popup can have working toolbar evidence alongside individual commands that still lack browser registrations. Check `plan.coverage.missingBrowser` before claiming command coverage.

The legacy `clean` flag describes the requested verification mode. It says nothing about the Git working tree. For a quick summary, read these fields on the single-target report or each entry in `results`.

- `evidenceSummary.artifactMatched` indicates a verified archive and a browser session with matching package inputs. `installed` indicates that the browser loaded the extension. When Chrome starts an empty shared profile, Lapel requires a successful installed scenario before reporting installation.
- `evidenceSummary.passed`, `failed` and `blocked` count cases across layers. A simulated pass counts here. Check the receipt grade and observed steps for native input. Plans and stale results carry no credit.
- `unverified` lists unresolved browser obligations and registration gaps by resource and reason. Check `diagnostics` for recovery steps. An empty list before planning completes gives no evidence.

Use the report’s `rerun` from the extension directory to repeat the selection. It pins a resolved base by commit, preserves the target and includes `--plan` when supplied. The command uses required shell variables for private paths. Set them to the same inputs and choose a fresh `LAPEL_ARTIFACTS` directory for screenshots. Review the command and the previous attempt before acting. Lapel never automatically replays a failed action.

Failure diagnostics and case details include a stable `failureId`. A case is identified by target, resource, layer and scenario name or one-based case number. Reordering unnamed cases changes their identity. Use the case’s own `rerun` for a focused test of its owner and layer.

Read the scenario name alongside the resource ID. If a case fails, check [`receipts[].failures`](diagnostics.md) for the failing step and a focused rerun command. Two cases can cover the same action. If an upgrade fails and a fresh installation passes, the group fails and the report keeps both results. For direct worker calls, `reply` distinguishes a successful value from a declared failure. An expected failure can pass a case without demonstrating a successful operation.

A changed run requires a matching browser registration for each command in `plan.coverage.directPopupCommands`. Register `Test.toolbar` for the command, or on Chrome list it in an installed scenario’s `covers` and verify its [command journey](journeys.md). Chrome also accepts the legacy `Test.chrome` fixture. A fixture can satisfy the registration requirement while `VerifyUnverifiedCommands` still reports a missing installed interaction.

A change to a file that defines several commands may leave the specific command unknown. A known base can identify a command whose graph entry changed. On an unknown base, review the missing list for every command you edited.

## Compare with a Git base

`check --changed` is the fast local comparison with the last successful check. `verify --changed` pins the requested commit and compares the current project with its Git blobs. Running more checks or reloading a browser cannot move that commit. A changed base during a verification invalidates the result.

Lapel reads the old files as data. It never runs the extension program from the old commit. When a matching local graph snapshot exists, `plan.base.graph` is `known` and resource and permission deltas include the prior state. A completed verification stores graph metadata for that input under `.lapel/` by entry, target and revision. This metadata does not grant test credit.

If the files differ and there is no matching snapshot, `plan.base.graph` is `unknown`. Lapel still reports the exact file changes and selects every current trigger and test. This catches a removed test or newly connected shortcut even on a fresh checkout. The resource and permission deltas are `null`. Read the current permission reasons under `plan.permissions.reasons.after`. When the files match the base exactly, the selection is empty and execution returns `incomplete`.

Git comparisons follow imports into packages declared in the enclosing workspace, including package exports. Use `--clean` for other external inputs, submodules or symlinks in the source inventory. The `VerifyBasePath` diagnostic names the unsupported Git entry. An unchanged root Markdown alias may point directly to a tracked, non-executable Markdown file in the same directory when neither file is imported.

## Check the package

1. If the entry directory contains `tsconfig.json`, Lapel runs the project's TypeScript with `--noEmit`, `noCheck` disabled and an empty temporary incremental cache. A missing configuration reports `skipped-no-config`. When configured, the program must include the definition and every TypeScript browser entry. If `VerifyEntryExcluded` appears, add the files named in `source` and `related` to `files` or `include`. For JavaScript definitions enable `allowJs` and use `checkJs` for type errors.
2. Lapel runs the production ZIP command in a fresh process, checks every archived file against the build inventory and installs the extracted package in a disposable profile. The original output and development session stay separate. A temporary ZIP is discarded after the run. To keep a copy, run `bun lapel zip` for the same target and compare the digest with `artifact.sha256`.
3. Lapel checks the test catalog against the reachable graph and runs the selected groups. Check `checks` for passes, errors and skips. A browser installation only proves that the package loaded. Unregistered tests, including standalone Bun test files, still need their own commands.

`revision` describes the sources. A compiler or dependency change can alter the artifact without changing that revision. Use the full ZIP digest for artifact identity. A test that checks a final value alone cannot establish how many times it was written.

## Measure the agent loop

From the Lapel repository root, run `bun run bench:agent` with the pinned Bun version. Pass a positive count such as `bun run bench:agent 5` to replace the default three trials. Each trial edits a disposable Markdown It copy, waits for the same browser profile to reload and measures inspection, change detection, Story, Scene, Play, a toolbar fixture in Chrome and tracing. CLI timings include process startup.

The final steps measure a verification plan and a clean check. On a non-Linux host the benchmark checks that native input is reported as `blocked`. Use `bun run test:native` for the real isolated run. Compare timings only across equivalent hosts, browser versions and verification states.
