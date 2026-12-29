# Test a Chrome upgrade offline

Use `BrowserTest.scenario` with `installation` to check that stored data survives an upgrade. The driver replaces the unpacked files at the same path in a disposable Chrome profile and checks the extension ID. For extensions with a worker, it also checks the worker entry file. The packages can share a version number.

For a page without a worker, seed the earlier package's keys, upgrade, then open the page and check what the user sees. Leave out the background binding and worker wake steps in the example below.

Review added permissions, host patterns and content script matches separately. Loading an unpacked build can grant new access without a prompt. The test cannot tell you whether users will need to accept new permissions, or verify Chrome Web Store delivery and update timing.

## Pin a previous build

Start with the [reading guide](chrome.md) and a trusted earlier Chrome ZIP that used the same `guideOpened` key. Both packages need Manifest V3 service workers and storage access for this example. Keep the original ZIP as `previous.zip` in a disposable project copy. Check `shasum -a 256 previous.zip` against your release record. Put that reviewed digest in the test as a literal. Computing the expected digest from the input on every run would silently accept a different package.

The importer accepts the single-disk ZIP 2.0 layout used by Lapel and WXT 0.21.4 with `zero-zip`. It also accepts the older WXT layout that sets the required ZIP version to 1.0 and writes empty DOS directory entries before their files. Both layouts require a root `manifest.json`, simple relative filenames and stored or deflated entries. The limits are 32 MiB compressed, 2,048 entries, 16 MiB per file and 64 MiB expanded. Extra fields, comments, links, duplicate paths, other JSZip layouts and ZIP64 archives can cause rejection. Keep the original pin if an archive fails validation. Repacking changes the input you are testing.

For several starting versions, point `LAPEL_PREVIOUS_ZIP` to a directory inside the runner containing one `<sha256>.zip` per pinned digest. Each case selects and verifies its own file. Use regular files and directories without symlinks.

## Register the case

Save this as `upgrade.ts`. Replace the placeholder with the 64 lowercase hexadecimal digits you verified. In `lapel.tests.ts`, add `import { upgrade } from "./upgrade.ts"` and include `upgrade` in the default array alongside the local worker case.

Every installed case needs `BrowserTest.Page` and at least one fixture origin. Open a page before opening the popup. Use `page.navigate` to change documents. An unexpected top-level navigation, including `pushState`, `replaceState` or a hash change, invalidates the document under test. Use [`article.history`](fixtures.md#change-routes) for an intentional route change and continue with the new document handle.

```ts upgrade.ts
import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Panel, Reader, Visits } from "./resources.ts"

export const upgrade = BrowserTest.scenario("GuideUpgrade", {
  source: import.meta.url,
  target: Visits,
  covers: [Reader, Panel, Visits.Status],
  installation: {
    network: "offline",
    origins: ["https://docs.example.test"],
    previous: { sha256: "REPLACE_WITH_REVIEWED_SHA256" },
  },
  uses: {
    extension: BrowserTest.Extension,
    storage: BrowserTest.Storage,
    background: BrowserTest.Background,
    page: BrowserTest.Page,
    popup: BrowserTest.Popup,
  },
  run: ({ extension, storage, background, page, popup }) =>
    Effect.gen(function* () {
      yield* extension.installPrevious()
      yield* storage.seed({ guideOpened: false })
      const before = yield* storage.checkpoint(["guideOpened"])
      yield* extension.upgrade()
      yield* extension.expectSameId()
      yield* storage.expectUnchanged(before, { for: "250 millis" })

      yield* background.terminate()
      const article = yield* page.open({
        url: "https://docs.example.test/guide/intro",
        html: "<article>How to brew tea</article>",
      })
      yield* background.expectRunning()
      yield* article.expectScript(Reader)
      yield* article.expectAttached("article > p")
      yield* storage.expectRaw("guideOpened", [], true)

      yield* popup.open(Panel)
      yield* popup.expectText("p", "Welcome back.")
      yield* popup.expectAction(Visits.Status, { success: true })
      yield* popup.close()
    }),
})
```

The test checks the saved flag before the article changes it. For a fresh installation, omit `previous`, the extension service and the steps before `background.terminate()`. Use `page.open` for the first fixture after installation or replacement. Use `page.navigate` for another document. Discard old document handles after either navigation or upgrade.

Each fixture needs an exact HTTP or HTTPS URL under a declared origin. Omit paths and trailing slashes from origins. Inline HTML can use a same-origin JSON fixture such as `responses: [{ url: "https://docs.example.test/tea", json: { minutes: 3 } }]` alongside `url` and `html`. Use distinct URLs without credentials, fragments or wildcards. Keep the fixtures synthetic.

## Check the installed controls

Open the real toolbar with `popup.open(Panel)`. Locate a control by its accessible name with `popup.button("Save")`, `popup.switch("Pause")` or `popup.byRole("textbox", "Filter")`. Role lookups inside a popup or a selected overlay include nested web components. A CSS selector such as `popup.locator("p")` stays in its own document or shadow root. Match one element per control. Wait for the state you need before interacting.

```ts
const filter = popup.byRole("textbox", "Filter")
yield* filter.expectVisible({ timeoutMs: 8000 })
yield* filter.fill("pot")
yield* filter.expectValue("pot")
yield* filter.expectFocused(true)
yield* popup.expectNoOverflow()
```

Visibility checks wait up to four seconds by default. Set `timeoutMs` to an integer from 1 to 30,000 for a known delay. Use [a named click or keypress](journeys.md) to tie a command to an observed result. On the page, use `article.overlay("reader-panel")` to scope a control to the overlay host, including a closed shadow root.

Use `popup.preview({ width: 296, height: 560, zoom: 2 })` to check layout in a separate extension document. End it with `popup.endPreview()` before continuing on the toolbar. Keep command checks on the actual toolbar. Use [screenshots](visual.md) to check appearance on either surface.

## Run in isolation

Only use trusted project code and archives. The CLI evaluates project modules during planning and executes test Effects with the runner’s privileges. Keep secrets out of source files, fixture origins, resource IDs and case names.

With a local Docker engine, Bun and a text `bun.lock`, run the [offline runner](offline.md) from the extension directory.

```sh
bun lapel verify --offline --previous-zip previous.zip --json
bun lapel test --id Visits --layer browser --offline --previous-zip previous.zip --json
```

For a fresh installation, omit `--previous-zip`. To handle the container yourself, prepare the [standalone project image](browser-tests.md#run-your-own-project-in-docker) through the `lapel-project:local` build. From the disposable project copy, run the following in place of that guide’s final command. The file list assumes the reading guide layout. The container receives no host profile or source mount. The driver requires Linux, the Docker marker `/.dockerenv` and only loopback networking. The sandbox override below is for this isolated test container only.

```sh
COPYFILE_DISABLE=1 tar -cf - extension.ts resources.ts reader.ts worker.ts popup.ts \
  lapel.tests.ts upgrade.ts tsconfig.json css.d.ts previous.zip |
  docker run --rm --init -i --network none --shm-size 1g \
    -e LAPEL_TEST_NO_SANDBOX=1 -e LAPEL_PREVIOUS_ZIP=/tmp/previous.zip \
    lapel-project:local sh -ec '
      tar -xf -
      mv previous.zip /tmp/previous.zip
      bun lapel verify --target chrome --clean --json
    '
```

For a focused run, substitute `bun lapel test --target chrome --id Visits --layer browser --json` inside the container. For a fresh installation, remove `previous.zip`, its `mv` command and the `LAPEL_PREVIOUS_ZIP` setting. A [verification runner](verification.md) needs the same isolation and any pinned ZIP on the machine that runs Chrome.

## Read the result

Choose a worker, automatic script or popup as the target. Use `covers` to associate the case with additional resources and worker actions for selection. Each needs an observed result on the current package. Earlier steps, a plan and the local worker fixture give no such credit.

Check the [verification report](verification.md) for `artifact.sha256`, a matching scenario `previousSha256`, the steps after `extension.upgrade` and the outcome for each resource in `evidence`. Inspect `diagnostics` even on a passing run. `VerifyUnverifiedEntries`, `VerifyUnverifiedActions` and `VerifyUnverifiedCommands` identify gaps in startup, direct replies and user interactions respectively. [Diagnose failures](diagnostics.md) with the case, step and focused rerun command. See the [upgrade fixture](../tests/browser/installed/fixture/lapel.tests.ts) for a queue that must also survive a cold start.

An unavailable offline profile blocks the installed case. A missing or mismatched previous ZIP fails it. Both leave independent cases in the report. In a mixed suite, ordinary browser cases still run in the normal browser environment. Run the entire suite in the isolated container if the production worker needs network isolation at startup.

- **Storage.** `seed` writes synthetic raw values. A checkpoint requires every named key to exist and returns a handle local to the case. `expectUnchanged` compares entire values and checks for changes observed since the checkpoint, including writes later reversed. The observer detaches during replacement. A change reversed in that gap can escape detection. The optional wait lasts up to five seconds. `expectRaw` waits for an exact JSON match at a path such as `["entries", 0, "id"]`. Use `[]` for the whole value. Use `expectAll(values)` to match the complete local storage object, including its set of keys, or `expectAbsent(key)` to check that a key is missing. These step receipts omit the keys and values.
- **Worker.** Keep termination, the triggering page or popup operation and the running check together. This sequence confirms a forced stop, a short quiet period and a subsequent wake. A concurrent event after the quiet period can also cause the wake. A successful worker reply alone cannot demonstrate a cold start or natural idle suspension.
- **Reader.** `expectScript` checks execution of the installed file in the current top-level document. Pair it with an outcome. For a script with an [activation](chrome.md#start-an-automatic-script-on-demand), it only shows that the activation ran. Here the fixture starts without a paragraph, then the reader inserts one. Use a standard CSS selector absent from the original HTML. Subframe assertions and selectors that require Playwright have no comparable baseline. If the fixture contains a declarative shadow root, Lapel withholds DOM change credit for the whole document because Playwright can match elements across shadow boundaries. A storage change or a direct reply can still establish an outcome.
- **Changes.** For a DOM or storage assertion to count toward a resource, look for `changed: true`. Lapel compares a matching element to the inert fixture HTML. It compares storage to the values just before navigation or a popup click. These comparisons rule out an outcome that was already present. Other page code or events might also contribute to a change. Use a direct action check for a specific reply.
- **Actions.** `popup.expectAction` makes a separate request from the open popup. From a matching document, use `article.expectAction(Reader, Visits.Seen, { success: undefined })` to exercise the reader’s authorized route. That would send another write. The example deliberately omits it, so the changed flag gives no direct reply evidence for `Visits/Seen`. Direct requests never establish that a UI click or startup code made the call.

Both action checks compare the exact encoded reply. Supply one of `success` or `error`, plus the action’s payload if required. For example, a queue action with a declared string error can use `yield* popup.expectAction(Capture.Resume, { error: "NoQueue" })`. A matching domain error passes that assertion and records `reply: "failure"`. A matching success records `reply: "success"`. Payloads, returned values and error details stay out of the report. A transport failure or unexpected reply fails the assertion.
