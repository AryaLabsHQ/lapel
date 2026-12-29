# Measure extension startup

A popup can appear before its Copy button works. Give Lapel a condition that describes when someone can use the page. The benchmark builds the production extension, opens it in isolated Chromium profiles and measures the time until all the conditions hold at once.

## Describe a scenario

Create `lapel.benchmarks.ts` beside `extension.ts`. Use fixture data you can safely commit.

```ts
import { Benchmark } from "@lapeljs/core/testing"
import { Editor, Outline, Panel } from "./resources.ts"

const paragraphs = Array.from({ length: 240 }, (_, index) => `Paragraph ${index + 1}`)

export default Benchmark.make({
  scenarios: [
    Benchmark.newTab("LongNote", Editor, {
      storage: { local: { paragraphs } },
      milestones: { shell: [{ selector: "h1", text: "Notes" }] },
      ready: [
        { selector: "#editor", editable: true, focused: true },
        { selector: "#editor > p", atLeast: 240 },
      ],
      budget: { startup: { gzip: 200_000 } },
    }),
    Benchmark.popup("CopyPage", Panel, {
      page: { html: "<h1>Article</h1>" },
      ready: [{ selector: "button", text: "Copy", enabled: true }],
    }),
    Benchmark.content("ArticleOutline", Outline, {
      page: { url: "https://article.fixture.test/long", html: "<h2>One</h2><h2>Two</h2>" },
      ready: [{ selector: "li", within: "article-outline", atLeast: 2 }],
    }),
  ],
  regression: { startup: 5 },
})
```

For an editor, check that the note has loaded, the editing surface accepts input and it has focus. A shell appearing makes a useful earlier milestone. For a popup, check that the primary button is enabled. For automatic content, supply the page the script should handle.

```sh
bun lapel benchmark
bun lapel benchmark --scenario LongNote --cold 0 --warm 30
bun lapel benchmark --json
```

By default, each scenario gets 5 cold runs and 15 warm runs. Set either count to 0 to skip it.

### Conditions

Each entry in `ready` and in a milestone is a condition. Every condition needs a `selector`. State checks look at the first match.

| Field            | Holds when                                                                  |
| ---------------- | --------------------------------------------------------------------------- |
| `selector`       | An element matches and the first match is visible.                          |
| `within`         | The match is inside the shadow root of this element. Closed roots work too. |
| `atLeast`        | At least this many elements match. The default is 1.                        |
| `visible: false` | An element matches, visible or not.                                         |
| `focused: true`  | The element has focus.                                                      |
| `editable: true` | The element accepts typing.                                                 |
| `enabled: true`  | The control isn't disabled.                                                 |
| `text`           | The element's text is exactly this, ignoring extra whitespace.              |
| `contains: true` | `text` can appear anywhere in the element's text.                           |

### Scenario options

| Option                       | Use                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `storage`                    | Raw values for `local` and `sync`. They replace everything stored in both areas before each open.                         |
| `page`                       | The page under the popup, or the page a content script runs on. A content script needs a `url` that its `matches` accept. |
| `milestones`                 | Named lists of conditions to report on the way to `ready`.                                                                |
| `budget.cold`, `budget.warm` | The highest `median` or `p90` for `ready`, in milliseconds.                                                               |
| `budget.startup`             | The most `bytes` or `gzip` bytes to load at startup.                                                                      |

Lapel serves the page from the scenario and blocks every other request.

## Read the results

The clock starts at page navigation. It excludes browser launch and the toolbar click. A cold run measures the first open in a new browser with a fresh copy of the seeded profile. Warm runs reuse the browser after two unmeasured opens.

| Milestone    | Reached when                                         |
| ------------ | ---------------------------------------------------- |
| `contentful` | The page first paints text or an image.              |
| `scripts`    | The page's initial scripts have run.                 |
| `ready`      | Every `ready` condition holds at the same moment.    |
| `shown`      | The browser has drawn the first frame after `ready`. |
| `settled`    | Fonts have loaded and two more frames have passed.   |

Reports list your own milestones between `scripts` and `ready`. For automatic content, `contentful` and `scripts` describe the page the script runs on.

The median describes a typical open. The 90th percentile (p90) uses the nearest rank. With five cold runs, that means the slowest run. Use more samples before drawing conclusions about occasional delays.

Startup size counts the scripts and styles loaded with the page, including module preloads and static imports. It excludes dynamic imports and dedicated workers. The gzip total adds up the compressed sizes of the individual files. Use `lapel size` to see the whole package.

## Compare builds

Use a size budget in CI and compare timing on the same machine. Lapel alternates which build goes first in each round. A timing regression has to exceed the configured percentage and add at least 5 ms to the median. A missed limit still returns the measurements.

```sh
# Check sizes in CI without opening a browser.
bun lapel benchmark --cold 0 --warm 0 --json

# Compare with a Git ref, an unpacked build or a ZIP.
bun lapel benchmark --compare origin/main
bun lapel benchmark --compare ../previous/dist
bun lapel benchmark --compare dist-1.0.0-6bc294f9b1fb.zip
```

Set `regression` beside `scenarios` to limit the increase over the compared build. `cold` and `warm` limit the median time to `ready`. `startup` limits the gzip size. Each value is a percentage.

```ts
regression: { cold: 25, warm: 15, startup: 5 },
```

A missed limit exits with status 1. The JSON report contains a `limits` entry for each limit it checked.

```json
{
  "ok": false,
  "code": "LAPEL_BENCHMARK_LIMIT",
  "limits": [
    {
      "scenario": "LongNote",
      "limit": "budget.startup.gzip",
      "unit": "bytes",
      "allowed": 100000,
      "actual": 100890,
      "ok": false
    }
  ]
}
```

If a page never becomes ready, the command stops after 15 seconds and names the condition it was waiting for. `ready[1].atLeast` is the `atLeast` check in the second `ready` condition.

```json
{
  "ok": false,
  "code": "LAPEL_BENCHMARK_OPEN",
  "message": "Scenario LongNote was not ready within 15 seconds.",
  "source": "lapel.benchmarks.ts",
  "resource": "Editor",
  "field": "ready[1].atLeast"
}
```

Reports contain names, sizes and times. They leave out selectors, fixture text, stored values, page addresses and absolute paths.

Only compare Git revisions you trust. Building a revision runs code from that revision with your permissions. Lapel needs the same lockfile to reuse installed dependencies. If the lockfile changed, pass an unpacked build or ZIP instead.

Lapel reads the revision from your local repository, so run `git fetch` first to compare with the latest `origin/main`. If your extension needs generated files that aren't committed, build that revision yourself and pass the folder.
