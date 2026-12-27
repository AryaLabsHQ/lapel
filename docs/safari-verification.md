# Verify Markdown It on desktop Safari

A green installation check and a blocked verification can both be correct. Start with the overall `status`. Then open `results` for the browser, `checks` for installation, `receipts` for each layer and `diagnostics` for the next step.

| Environment                              | What it can establish                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Linux, isolated display per run          | Chrome and Firefox extension UI, shortcuts, menus and clipboard outcomes with their native drivers      |
| macOS with [SafariDriver](dev.md#safari) | Desktop Safari installation, replacement on edit and teardown. Story, Scene and Play use test services. |
| Separate macOS WebKit test app           | How the packaged code behaves in Apple's extension engine under the host's permissions and input policy |

SafariDriver controls web content in an [isolated automation window](https://developer.apple.com/documentation/safari-developer-tools/webdriver). Lapel cannot identify and operate Safari's extension toolbar, send a browser shortcut or select a browser menu there. For Markdown It the toolbar and seven browser cases stay `blocked` with grade `not-run`, even if `checks.safari` passed. The nine local cases can pass with grade `simulated`. A release decision that requires Safari UI coverage needs a separate check in a disposable Mac profile. See [temporary installation](tooling.md#build-for-safari-on-macos).

## Run one check across Linux and macOS

Use the [prepared runner protocol](verification.md#verify-on-prepared-runners) with a trusted adapter. Start from a clean Lapel checkout. Use the same commit, pinned Bun, lockfile and dependency versions everywhere. Copy the same uncommitted files into each worker when checking an edit. The `git archive HEAD` command below excludes staged changes, unstaged edits and untracked files.

```sh
entry=examples/markdown-it/extension.ts
bun lapel verify "$entry" --all --clean --plan --json
bun lapel verify "$entry" --all --clean --runner /absolute/path/to/adapter --json
```

Planning leaves the adapter idle. A complete Markdown It run exits nonzero with Safari blocked. For a local edit use `--changed --base HEAD` in place of `--clean`. The coordinator needs the Git baseline. The workers only need the current files.

### Prepare the workers

Build the Linux image from the same commit as the coordinator. Save the printed image ID for the adapter.

```sh
git archive HEAD | docker build -q --target native -f tests/browser/Dockerfile \
  --build-arg ENGINE=firefox --build-arg FIREFOX_VERSION=162.0.2 \
  --build-arg BUN_VERSION="$(cat .bun-version)" \
  --build-arg PLAYWRIGHT_VERSION="$(bun -p 'require("./package.json").devDependencies.playwright')" -
```

Use a disposable macOS guest with an active desktop, Safari 27 or later, Remote Automation already enabled, Safari closed and no other driver session. Disable clipboard and folder sharing. In this example the guest has Bun in `/tmp/lapel/bin` and a copy of the project at `/tmp/lapel/project`. Install dependencies with `bun install --frozen-lockfile --ignore-scripts` during preparation. Keep each test's profile, display and clipboard isolated.

Run this smoke check **inside the guest** to verify the production install, a development edit, authenticated worker startup for both revisions and cleanup.

```sh
LAPEL_TEST_SAFARI=1 LAPEL_TEST_SAFARI_TRACE=1 bun tests/browser/safari.ts
```

If the extension cannot reach the loopback trace listener, check [tracing](trace.md). Omitting `LAPEL_TEST_SAFARI_TRACE` permits an unavailable trace channel and gives weaker evidence.

### Example adapter

Save the following outside the project, substitute your absolute paths, image ID and guest name, and make it executable. The example uses Docker and a running [Tart](https://tart.run/) guest with its guest agent. Lapel starts the adapter in `/` with only `PATH=/usr/bin:/bin`. Use a dedicated Docker socket and Tart home. No authentication material belongs in the script or the job.

```sh
#!/bin/sh
set -eu
case "${1:-}" in
  chrome|firefox)
    exec /opt/homebrew/bin/docker --host unix:///absolute/path/to/docker.sock \
      run --pull=never --rm -i --init --network none --shm-size=1g \
      -e LAPEL_TEST_NO_SANDBOX=1 -e LAPEL_FIREFOX_NATIVE=1 \
      sha256:REPLACE_IMAGE_ID /usr/bin/timeout -k 3 165 \
      bun lapel verify-runner examples/markdown-it/extension.ts
    ;;
  safari)
    export TART_HOME=/absolute/path/to/tart-home
    exec /opt/homebrew/bin/tart exec -i REPLACE_GUEST /bin/sh -c '
      set -eu
      cd /tmp/lapel/project
      export PATH=/tmp/lapel/bin:/usr/bin:/bin:/usr/sbin:/sbin
      exec /usr/bin/timeout -k 3 165 bun lapel verify-runner examples/markdown-it/extension.ts
    '
    ;;
  *) exit 64 ;;
esac
```

Keep stdin and stdout reserved for the protocol. Each worker has its own time limit below the coordinator's three minutes. If an adapter is interrupted, inspect its container or guest before running another job. A `VerifyRunnerMismatch` names the target and differing input. Refresh that worker from the coordinator's exact sources and toolchain.

If `LAPEL_SAFARI_INSTALL` appears, inspect the isolated session and manifest before trying a fresh session. For `LAPEL_SAFARI_TEARDOWN`, confirm that automation ended before starting another session. Keep `--runner` when repeating verification.

## Check WebKit behavior separately

The [test host](../tests/browser/webkit/Host.m) uses `WKWebExtensionController` with a temporary data store. It grants the declared permissions, permits `activeTab` on a trigger and loads the files expanded from a digest-checked ZIP. It observes the guest clipboard and the page. The host validates its own tagged shortcut and passes the event to WebKit’s `performCommandForEvent:`. For clicks it collects a tagged Core Graphics down/up pair and dispatches one AppKit pair to the fixture window. It presents the action view in a panel, selects matching menu items programmatically and uses fixture-selected text.

Build the helper from the same checkout on an Apple Silicon Mac with the macOS 27 SDK. Use a new output path. The builder enables ARC, embeds a digest of the three native sources and prints the binary SHA-256. Record that value on the trusted build machine. Run the binary only in the isolated guest.

```sh
bun tests/browser/webkit-build.ts /absolute/path/to/lapel-host
```

Use an offline Apple Silicon VirtualMac with a single display, no shared clipboard, a non-root console user and preauthorized event posting. Disable shared folders and clipboard sharing in the VM configuration. The harness cannot detect either setting. Stop other UI tests. Copy the helper to a private path in the guest alongside a matching project checkout. It must be owned by the user or root and writable only by its owner. The network checks require no active IPv4 or IPv6 state and allow loopback and dormant tunnel link-local addresses. As the console user, create the opt-in file once in the fresh guest and run the suite.

```sh
(umask 077 && set -C && : > /tmp/lapel-safari-test-guest)
LAPEL_WEBKIT_HOST_SHA256=REPLACE_TRUSTED_DIGEST \
  bun run test:webkit --isolated-guest /absolute/path/to/lapel-host
```

The suite runs `control`, `shortcut`, `popup`, `picker`, `page`, `selection`, `frame` and `frame-selection`. Append names to select a subset. Exit 0 means the selected observations passed, 1 indicates a failure and 2 indicates a blocked run. A missing top-level menu item fails the check. A missing subframe item reports `subframe-menu-absent` and keeps the full suite at exit 2. Inspect the outcome before repeating an action.

With WebKit on macOS 27.3 the no-trigger control left access and the clipboard unchanged. The shortcut, popup copy and saved preview after reopening, element picker, page menu after navigation and top-level selection passed. Both `srcdoc` frame menus were absent with only `activeTab` and no standing website access. Keep those results blocked. These two cases give no evidence about other iframe URLs or the cause of the missing items.

Compare `revision` and `artifact.sha256` with the Safari report. Even a match leaves `safariCredit: false`. The host cannot establish Safari's shortcut assignment, toolbar behavior, permission prompts, permission revocation on navigation, browser-managed background restarts or raw storage fields. Its report stays outside `lapel verify`.
