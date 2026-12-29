# Test a browser interaction

A browser scenario names a resource, requests only the services it needs and runs a scoped Effect. Use the same declaration for the scenario and the operation. For a keyboard test, Lapel resolves the shortcut assigned to that command in the installed extension.

For Chrome worker actions, automatic scripts or storage across an upgrade, use an [offline installation scenario](installed.md). It runs in a disposable Linux container. Keep native shortcut, menu and clipboard checks in separate scenarios.

From the Lapel checkout, use Docker to run the shared Markdown It scenarios in Chrome and desktop Firefox.

```sh
bun run test:native
bun run test:firefox
```

`test:native` runs Chrome. `test:firefox` checks Firefox at the minimum version, then runs [both targets](verification.md#verify-every-declared-target) with a newer Firefox release. Docker builds Linux images with the pinned browsers and dependencies. The test container runs offline as a separate user. It receives a copy of the workspace with no host profile, display, clipboard or source mount. The browser driver opens its own Xvfb display for native input. This lets a Mac developer run the same keyboard and menu tests as Linux.

## Check Safari installation

In a disposable macOS virtual machine with [SafariDriver configured](dev.md#safari), run `LAPEL_TEST_SAFARI=1 bun tests/browser/safari.ts` from the repository root. This checks production installation, development reload and the reported limits on toolbar and native input testing. It sends no keystrokes and leaves the clipboard alone.

Set `LAPEL_TEST_SAFARI_TRACE=1` alongside `LAPEL_TEST_SAFARI=1` to require an authenticated background page for both the initial build and the reload. The test waits up to eight seconds per revision. Without this setting, the smoke test reports whether telemetry reached the listener and permits an unavailable trace.

Markdown It’s [`CopyFrame` and `CopySelection` scenarios](../examples/markdown-it/test/Browser.cases.ts) both target the second embedded document. Safari needs website access for that frame to offer the menu and inject there. With `activeTab` alone, the menu can be missing inside a `srcdoc` frame even when it works on the main page. A successful top-level copy does not cover either scenario.

To exercise the packaged code in a separate macOS app, follow the [isolated WebKit test instructions](safari-verification.md#check-webkit-behavior-separately). The operator must isolate the guest and disable shared folders and clipboard sharing before the run. The harness cannot check every host setting. WebKit observations receive no Safari verification credit.

## Add a shortcut test

For example, add this case to the array in [Markdown It's browser suite](../examples/markdown-it/test/Browser.cases.ts). The suite already imports `BrowserTest` from `@lapeljs/core/testing`, `Effect` from `effect` and `Shortcut` and `LastClip` from its resources.

```ts
BrowserTest.scenario("CopyRecipe", {
  source: import.meta.url,
  target: Shortcut,
  uses: {
    page: BrowserTest.Page,
    keyboard: BrowserTest.Keyboard,
    clipboard: BrowserTest.Clipboard,
    storage: BrowserTest.Storage,
  },
  run: ({ page, keyboard, clipboard, storage }) =>
    Effect.gen(function* () {
      yield* page.open({ html: "<title>Tea</title><h2>Boil water</h2>" })
      yield* keyboard.press(Shortcut)
      yield* clipboard.expectText("## Boil water", { contains: true })
      yield* storage.expectFields(LastClip, { kind: "page", title: "Tea" })
    }),
})
```

Register the array by spreading it into the default export of [lapel.tests.ts](../examples/markdown-it/lapel.tests.ts). Use a unique scenario name per target resource and supply `source: import.meta.url` when declaring it in a separate module. Keep initialization free of side effects. Lapel reads the registrations while planning.

On Linux with Chrome for Testing and the Xvfb tools installed, run from `examples/markdown-it`.

```sh
bun lapel api BrowserTest.scenario --json
bun lapel test --layer browser --id copy-as-markdown --json
bun lapel verify --clean --json
```

The focused command runs every browser scenario for the command ID. A development session is optional. [Full verification](verification.md) associates observations with a freshly produced ZIP and checks the other required triggers.

## Pick the right assertion

| Service      | Behavior to exercise                                                                                                                                                                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Page`       | Open a local HTML fixture, select text in a frame, click a control, observe an element or navigate. Use the new document handle after navigation.                                                                                                         |
| `Keyboard`   | Deliver the registered shortcut. An explicit key expectation can catch an unintended binding change.                                                                                                                                                      |
| `Menu`       | Choose a page, frame or selection command on plain text. Avoid links, media and editable controls. For selection menus, select text in the same frame first.                                                                                              |
| `Popup`      | Activate the installed popup, interact with it and check visible text. Close and reopen to exercise restoration.                                                                                                                                          |
| `NewTab`     | Open the [new tab page](new-tab.md) in Chrome, click and fill controls and check text. Open two tabs to check that storage changes reach both.                                                                                                            |
| `Background` | Terminate background execution and check that a subsequent real event starts it again. Forced termination tests recovery. It does not measure natural idle suspension.                                                                                    |
| `Clipboard`  | Compare text from the isolated system clipboard. Use exact equality for selections.                                                                                                                                                                       |
| `Storage`    | Check an entire schema-encoded value or compare known fields of a versioned record with `expectFields` when timestamps vary. Seed and check raw keys with `seed`, `expectRaw`, `expectAll` and `expectAbsent`. Pass `{ area: "sync" }` for synced values. |

Keep actions sequential within a scenario. Pair every trigger with a visible result in that scenario before another trigger or navigation. For example, a keyboard press followed by a clipboard check establishes input and output together. A test that only sends keys supplies no output evidence.

Read each step’s `mode` and `mechanism` together. In the Linux runner, `x11` identifies input or clipboard observations on an isolated display. Chrome and Firefox use it for shortcuts and menus. Selecting text in a fixture is simulated. Firefox opens the popup with a native toolbar click and activates controls inside it through WebDriver. Chrome opens the popup through its debugging protocol (`cdp`) and uses a fixture click inside it. A popup opening does not establish how a control was activated.

If a driver cannot perform a requested operation, the scenario reports `blocked` with the operation in `failedStep`. The earlier steps remain visible. A blocked scenario cannot establish the trigger’s outcome.

A system clipboard check establishes the final value. Use a separate [toolbar fixture](agent.md#register-tests) to count write attempts. The fixture intercepts the clipboard writer even when the browser opens a real popup.

## Test an edit at the end of a page

A test that waits for the saved indicator before closing a tab misses a common failure. Make closing or leaving the page the next step after the edit. Reopen the page and check the actual contents.

```ts
const tab = yield* newTab.open(NewTab)
yield* tab.locator(".ProseMirror").type("Plan")
yield* tab.close()
const reopened = yield* newTab.open(NewTab)
yield* reopened.expectText(".ProseMirror", "Plan")
```

A restart is a clean browser quit followed by a launch with the same profile. Chrome loads the unpacked extension again, so its installation listener can run again. Test crash recovery separately.

For a second case, keep two tabs open and edit the same document. Check the conflict controls, choose a resolution, then press `Mod+z` in the editor and verify the restored content. To exercise a browser restart, declare `BrowserTest.Browser` in `uses` and call `yield* browser.restart()`. Reopen the page with a fresh handle.

For a Chrome popup, request a close in the same task as the click. Lapel controls the page lifecycle to test whether the handler sends a write before returning. This is a stress test. It does not reproduce the timing of an ordinary close. Reopen the popup and check the saved value.

```ts
yield* popup.click("#dark", { command: Commands.Save, close: true })
yield* popup.open(Panel)
yield* popup.expectText("#theme", "Dark")
```

The browser delivers the click. Lapel then blocks later writes through the usual extension storage, messaging, local storage and IndexedDB methods while the page closes. Already captured method references, direct property assignments, an existing port, a fetch to a server or a message sent directly to a service worker can bypass those controls. Use a target whose click propagates out of its shadow root. Lapel stops reporting errors from the closing page after it blocks writes, so assert the result after reopening the page. Use an ordinary click in a separate case to catch a rejected asynchronous handler. Keep a second case with a separate `popup.close()` or `tab.close()` step if you flush on exit. A local recovery copy made during `pagehide` can survive a self-close even when a `chrome.storage` write started there is lost. Use a separate close step in Firefox.

In Chrome, test a refused write separately. This exercises promise-based storage writes such as Lapel’s bindings. Calls made with callbacks still reach the browser. After opening the popup, install the refusal before the click. Verify the failure reached the page, check the visible error, then lift the refusal and exercise the user's retry.

```ts
const refusal = yield* popup.refuseWrites({ area: "sync", limit: "WriteRate" })
yield* popup.click("#dark")
yield* refusal.expectInjected()
yield* popup.expectText("[role=alert]", "Try again later")
yield* refusal.recover()
yield* popup.click("#retry")
```

Use `page.open({ body: '{"ok":true}', contentType: "application/json" })` to test an overlay on an HTTP response. Try a second case with a body the viewer declines. Assert that the original text remains readable.

## Keep native input isolated

For Chrome on Linux install Playwright's Chromium binary and runtime libraries plus `xvfb`, `xauth`, `xdotool` and `xclip`. The driver creates the display. Setting an environment variable or pointing it at an existing desktop cannot grant native input. If a display is unavailable, a case that needs one reports `blocked`. Run `bun run test:native` from this repository for the container route.

Firefox reserves browser UI automation for the offline Linux test container. The runner sets `LAPEL_FIREFOX_NATIVE=1`, disables external networking and starts Firefox on a private Xvfb display. Setting the flag on a desktop host does not enable native input. The browser driver needs access to Firefox’s own toolbar and menu controls, so Firefox `toolbar` and `browser` cases require this environment. Ordinary [Firefox development](dev.md#develop-in-desktop-firefox) uses a temporary profile without that privileged automation.

Use synthetic pages and data. The CLI runs local project code and test Effects with the user's privileges, so use it only with trusted projects. Avoid secrets in public test names and resource IDs.

## Run your own project in Docker

For a standalone project, build the browser image once from the Lapel checkout. Set `app` to a **disposable copy** of your extension with `@lapeljs/core` installed from npm and its own `package.json` and Bun lockfile.

```sh
app=/absolute/path/to/project-copy
docker build --target firefox -f tests/browser/Dockerfile \
  --build-arg BUN_VERSION="$(cat .bun-version)" \
  --build-arg PLAYWRIGHT_VERSION=1.66.1 --build-arg FIREFOX_VERSION=162.0.2 \
  -t lapel-browsers:local .
cd "$app"
```

Prepare the project dependencies in a second image. This step uses the network. Keep credentials and unrelated files out of the Docker build context. Adapt the file list for any additional local dependencies.

```sh
docker build -t lapel-project:local -f - . <<'DOCKER'
FROM lapel-browsers:local
USER root
RUN mkdir /app && chown bun:bun /app
USER bun
WORKDIR /app
COPY --chown=bun:bun package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
DOCKER
```

After each edit, send the source files to a fresh offline container. The list here matches Markdown It. Adjust it to include your own entries, resources, tests and static files. Exclude secrets, local caches and generated output.

```sh
COPYFILE_DISABLE=1 tar -cf - extension.ts lapel.tests.ts tsconfig.json src test public |
  docker run --rm --init -i --network none --shm-size 1g \
    -e LAPEL_TEST_NO_SANDBOX=1 -e LAPEL_FIREFOX_NATIVE=1 \
    lapel-project:local sh -ec 'tar -xf - && bun lapel verify --all --json'
```

Read the overall status and each target’s evidence. The container has no Git history. Run `bun lapel verify --changed --base HEAD --plan --all --json` in the original checkout to inspect an edit. Rebuild the project image when dependencies change.
