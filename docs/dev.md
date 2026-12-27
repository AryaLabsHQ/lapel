# One browser across CLI calls

Run the following command in a trusted extension project with Chrome for Testing installed. Leave the process running.

```sh
bun lapel dev --json --headless
```

Wait for a `loaded` event with `stale: false`. Omit `--headless` to use the disposable browser yourself. From the same project, use a second terminal for commands such as

```sh
bun lapel check --changed --json
bun lapel inspect --json
bun lapel test --id Panel/CopyPage --layer toolbar --json
bun lapel trace --last --json
```

Use an ID with a registered `Test.toolbar` case in your own project. The test runner clears extension storage and uses a fresh fixture document. Keep manual work you want to preserve outside this profile. Only one test request runs in the session at a time. If the connection drops during a test, its effects may already have run. Lapel does not retry.

## Develop in desktop Firefox

Use a project that [declares a Firefox target](tooling.md#choose-a-browser), such as Markdown It. Install desktop Firefox 153 or later. Put `firefox` on your `PATH` or set `LAPEL_FIREFOX_EXECUTABLE_PATH` to the browser executable. From the extension directory, run

```sh
bun lapel dev --target firefox --json
```

Lapel starts a new Firefox profile and installs the extension temporarily through WebDriver BiDi, Firefox’s browser automation protocol. Wait for `loaded`, then open an ordinary page in that window. In Markdown It, select a passage and choose **Copy Selection as Markdown** from the context menu. From a second terminal in the same directory, run

```sh
bun lapel inspect --target firefox --json
bun lapel check --target firefox --changed --json
bun lapel trace --target firefox --last --json
```

Keep `--target firefox` on each command. Omitting it selects Chrome. After an extension edit, wait for `reloaded` and refresh the page. A `replanned` event means the test plan changed without an extension reload. Firefox uses the declared add-on ID to retain local extension storage across reloads. Restart the session if you change that ID. Closing the session discards the profile.

Use `--headless` for unattended development. To test native input and clipboard behavior, run `bun run test:firefox` from the Lapel repository root with Docker running. Firefox requires the [isolated runner](browser-tests.md#keep-native-input-isolated) for automated `toolbar` and `browser` cases. A manual session can still capture a trace when you use the popup yourself.

## Safari

Use a dedicated macOS environment with Safari 27 or later and [Remote Automation](https://developer.apple.com/documentation/webkit/testing-with-webdriver-in-safari) already enabled. SafariDriver requires a visible automation window and supports one session at a time. Finish any other WebDriver session first. Lapel never enables automation or takes over a running driver.

Start with Safari closed, preferably in a fresh disposable guest. An ordinary Safari instance, including one restored at login, can reject the automation session and leave SafariDriver waiting until Lapel reports `LAPEL_DRIVER_UNAVAILABLE`. On a dedicated test machine, save your work and quit Safari yourself before retrying. Lapel never quits an existing Safari instance for you.

From `examples/markdown-it`, start the watcher and wait for `loaded` with `stale: false`.

```sh
bun lapel dev --target safari --json
```

Run these checks from another terminal in the same directory.

```sh
bun lapel check --target safari --changed --json
bun lapel test --target safari --id Panel/OpenShortcuts --layer play --json
bun lapel trace --target safari --last --json
```

A successful reload removes the previous extension and installs the next build. Use the new `extensionId` and `loaded` revision. Extension storage may reset. A failed build keeps the watcher running. An unconfirmed installation or removal ends the session because Lapel cannot establish which files are active.

The Play case checks Markdown It’s shortcut settings UI with test services. SafariDriver cannot operate the toolbar, menus or native shortcuts. An empty or [unavailable trace](trace.md#privacy) cannot confirm a user action. Stop the watcher with Ctrl+C before running `bun lapel verify --target safari --clean --json` or [installing a temporary extension by hand](tooling.md#build-for-safari-on-macos).

A forced kill (`SIGKILL`) prevents cleanup. If a new run reports `LAPEL_DRIVER_UNAVAILABLE`, check whether a driver is still running. End only a session you know belongs to the stopped command. If you cannot establish ownership, use a fresh disposable environment.

## Read the event stream

Each line has `schemaVersion: 1`, `command: "dev"`, and an `ok` flag. A build starts with `building`. The browser reports `loaded` on the first installation and `reloaded` on a replacement. A `replanned` event updates the tests without a build or installation. Watch for `failed` on a build or catalog error and `rejected` on a recoverable installation failure. Recoverable failures include a diagnostic and leave the watcher running. On Safari, an installation failure ends the session with a final `ok: false` diagnostic, normally `LAPEL_SAFARI_INSTALL`, with no `event` field.

| Field            | Meaning                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| `source`         | Last readable digest of tracked files, or null before the first successful scan                  |
| `built`          | Source digest of the last successful build, even if the browser rejected it                      |
| `loaded`         | Source digest of the last build accepted by the browser                                          |
| `accepted`       | Project revision the session can test against the installed code, absent before the first load   |
| `artifactSha256` | SHA-256 of the accepted installation's file inventory, including Chrome's temporary manifest key |
| `extensionId`    | The ID in this isolated browser                                                                  |
| `contexts`       | Last revision seen per host. Safari shows `worker` only once the current build reports.          |
| `stale`          | The running extension cannot currently prove the requested revision                              |

Before the first success, fields that require a build or installation are null. A successful build alone does not make a session current. Check that `stale` is false, `source` matches `accepted` and `built` matches `loaded`. Browser tests refuse stale sessions. An edit observed during a test marks the receipt stale and delays the update until that run finishes. Rerun the affected case after the next `reloaded` or `replanned` event. Reload existing manual tabs to discard DOM changes made by old content scripts.

If a save interrupts a source scan, the browser keeps the last accepted build. Lapel marks the session stale and checks again automatically, even when the files return to their previous contents. Failed scans delay further rebuild attempts by up to 30 seconds. A completed test keeps its counts and reports `stale: true` when the source cannot be verified.

## Reuse the accepted plan

The watcher follows [imported workspace sources](agent.md#read-the-change-report) across package boundaries. The session keeps the inspection report for the installed extension and the latest accepted tests. When the source still matches, `inspect --json` can reuse that report and `check --changed --json` computes changes against your last successful check. The check reads a fresh source snapshot before updating the baseline. Its `planOrigin` field indicates whether the plan came from the accepted development build (`dev`) or an independent planner process (`fresh`). A broken test catalog still lets the browser load an otherwise valid build. Fix the catalog before relying on inspection or tests.

If you edit only `lapel.tests.ts` or an existing JavaScript or TypeScript module used exclusively by the tests, Lapel checks the plan in a fresh process. If the extension plan and tracked build inputs are unchanged, `replanned` advances `accepted` and clears earlier traces. The browser keeps its extension, storage and open tabs. The installed revision (`loaded`) and `artifactSha256` stay the same. A broken catalog during this update leaves the session stale until you fix it.

Compare new test receipts with `accepted` and [trace revisions](trace.md#read-the-events) with `loaded`. Replanning runs no tests. Rerun the affected cases even if their names stayed the same. Adding or deleting files, changing public assets or editing code shared with the extension triggers a build. For example, changing one stylesheet used by both a popup’s `@import` and a shadow root’s text import reloads the extension. Refresh the fixture page to see the new shadow styles.

Use `check --json` for a fresh full plan. Clean verification always runs independently of this session. If the connection drops before an incremental check returns, Lapel cannot tell whether the baseline advanced. It reports an error so you can request a full check explicitly.

## Run a focused UI test

```sh
bun lapel test --id Panel/CopyPage --layer play --json
```

Use `story`, `scene` or `play` to run UI cases without opening a popup. The [worker layer](chrome.md#test-a-lost-reply) also runs locally. With a current development session, the command can use a fresh Bun process that already loaded framework code. Lapel keeps up to two such processes ready when the project registers several local test layers. Each worker loads your project for a single request and exits after the run. Test state never carries into the next invocation. Without a session, these layers still work independently.

Check the reported revision, case count and `stale` flag. A failed or stale receipt exits nonzero. After an edit, wait for `reloaded` or `replanned` with `stale: false` before rerunning the case. If the connection drops after dispatch, Lapel reports an unconfirmed outcome and leaves the decision to rerun with you.

## Isolation and recovery

Each build runs in a fresh Bun process. If Bun cannot resolve an import, Lapel retries compilation once after a short delay in case a save briefly removed the file. Keep module initialization free of side effects. This retry never repeats a test or extension installation.

The watcher polls the same content digest as the CLI, including tracked relative imports outside the project. Restart after dependency installation, changes to your local Lapel checkout or configuration changes outside the tracked inputs. The project revision identifies the tracked project sources. Use the artifact digest to compare built bytes.

Machine mode writes to `.lapel/dev` on Chrome, `.lapel/firefox/dev` on Firefox and `.lapel/safari/dev` on Safari. Interactive text mode uses `dist`, `dist-firefox` and `dist-safari`, respectively. A custom `--outdir` applies to all three. Chrome reads a separate private copy for each candidate. A temporary public key keeps its ID and storage stable across successful reloads. On rejection, the previous copy remains available and Lapel restores the previous accepted output if it can safely replace the generated directory. Use `build` or `zip` for a production artifact.

Each entry and target pair has its own private Unix socket. It supports status, inspection, incremental checks, registered tests and the latest trace. Chrome debugging stays on Playwright's private pipe. The [trace debugger](trace.md#read-the-events) can keep the service worker alive longer. Firefox uses a temporary loopback connection for WebDriver BiDi.

Closing the browser or sending Ctrl+C, SIGTERM or SIGHUP ends the session and removes its socket, private installation and temporary profile. A forced kill can leave an owner-only directory behind. Lapel refuses to take it over. Use the exact `/tmp/lapel-<uid>-<hash>` directory named by the diagnostic. Verify that the previous dev process has stopped and that the directory belongs to your account before moving it aside.

If the private socket is missing or refuses a connection, `check --json` can still report a fresh plan with `session: null` and a `sessionDiagnostic`. Local test layers can run independently when the connection fails before dispatch. Traces require a live session on every target. Focused `toolbar` tests require a live session on Chrome and Firefox. On Safari they return `LAPEL_SAFARI_TOOLBAR` with or without a session. Legacy `chrome` tests run only on Chrome and require a live session there. The `browser` layer runs independently.
