# Check an installed extension visually

Use an [installed Chrome scenario](installed.md) with synthetic data. A screenshot captures
the browser’s rendered pixels, including any sensitive text and overlapping content in the
capture area. Keep secrets out of the fixture, screenshot names and baseline directory.
Lapel keeps this evidence local. Review PNGs before sharing them.

## Select installed scenarios

Run `bun lapel test --visual --json` with the [offline runner](offline.md) to exercise Chrome scenario groups with an installed case. A group includes all browser cases on that owner, even those without a screenshot. Add `--changed` to select groups affected since the last successful visual run. The first run selects every group. This baseline is independent of `lapel check` and of the reference PNGs. Supplying `--baselines` forces the comparisons to run.

An automatic content script can change a page captured by another scenario. When such a script changes, Lapel includes every installed group that uses the page fixture. Use `covers` to declare other operations a scenario exercises.

A result of `unaffected` reports that no scenarios ran. To generate a full set of PNGs, omit `--changed` and pass `--artifacts`. For the reading guide upgrade below, set `LAPEL_PREVIOUS_ZIP` to the path of the pinned ZIP or pass `--previous-zip previous.zip` on each run.

## Collect a reference

Capture the popup after it reaches a known state. For example, add the following step after
the welcome message check in the [reading guide scenario](installed.md#register-the-case),
before closing the popup.

```ts
yield* popup.screenshot("guide-welcome")
```

To check a smaller area, use a locator such as `popup.locator("p").screenshot("guide-message")`.
The document returned by `page.open` and its `overlay(host)` handle also support captures.
Choose a unique name for each capture across the run. Start with a lowercase ASCII letter,
then use lowercase ASCII letters, digits, underscores or hyphens, up to 64 characters total.

By default, `screenshot` records a measurement with `persisted: false`. The step’s `visual`
receipt includes the name, dimensions, byte count and SHA-256 digest. It omits screenshot
bytes, file paths and selectors. To save the PNG, pass a dedicated, empty output directory
to the local offline runner. Use `test-results` or a location outside the project so saved
images cannot change the source revision during verification.

```sh
bun lapel verify --target chrome --offline --artifacts ./test-results/reference --json
```

Inspect `test-results/reference/guide-welcome.png`. Copy only approved images to a separate
baseline directory, keeping their filenames. Use the same browser, fonts, viewport and scale
for future comparisons. Check that the expected data has arrived first. Before each capture,
Lapel allows up to 750 ms for fonts and finite animations to settle. Paused and repeating
animations can still appear mid-frame. For precise comparisons use a stable fixture or a
preview with reduced motion.

## Compare later runs

Replace the capture step with an assertion.

```ts
yield* popup.expectScreenshot("guide-welcome")
```

Supply the reviewed baselines and a fresh output directory.

```sh
bun lapel verify --target chrome --offline --artifacts ./test-results/current \
  --baselines ./visual-baselines --json
```

The baseline must already exist. Lapel never creates or updates it automatically. The host
checks the returned images against the receipts and repeats each comparison using the
staged references. On a pixel mismatch, the step fails and the actual PNG remains available
for inspection. A missing or invalid reference fails the step before an image is saved.

By default, every decoded color and alpha channel must match exactly. Compression differences
do not affect the result. If the fixture has known rendering variation, use a narrow allowance.

```ts
yield* popup.expectScreenshot("guide-welcome", { threshold: 1 / 255, maxDiffPixels: 2 })
```

Here a channel can differ by one intensity level. A pixel counts once if any channel exceeds
that allowance. Up to two such pixels can differ. Both options default to zero. `threshold`
ranges from zero to one. Different image dimensions always fail, with both sizes in the
receipt and no `diffPixels` count.

Use flat directories of regular PNG files without links. Keep only the intended baselines
in the input directory, since the runner receives the whole set. Each set is limited to
64 files and 64 MiB total. Each image may use up to 8 MiB, 8,192 pixels per edge and
16,777,216 pixels overall. Use Chromium’s original non-interlaced, 8-bit RGB or RGBA PNGs.
Additional metadata and edited formats can cause verification to fail.

To request a diagnostic screenshot when an installed browser control fails, add
`--capture-failures` alongside `--artifacts`. The failure receipt identifies the PNG by
its generated ID. Use synthetic data throughout the visible surface, even for checks
that target a single control.

Only screenshots with a matching receipt reach the output directory. If a scenario fails
or is blocked after capture but before reporting it, Lapel validates and discards the
unreported PNG so you can still see the original failure. A passing run rejects any extra
file. Missing, altered or invalid images fail verification on every run.
