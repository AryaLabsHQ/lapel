import assert from "node:assert/strict"
import { cpSync, existsSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { networkInterfaces } from "node:os"
import { join, resolve } from "node:path"

assert.equal(process.platform, "linux")
assert.ok(existsSync("/.dockerenv"))
assert.deepEqual(Object.keys(networkInterfaces()), ["lo"])

const root = resolve(import.meta.dir, "../../..")
using scratch = mkdtempDisposableSync(join(root, ".lapel-stalled-"))
cpSync(join(import.meta.dir, "fixture"), scratch.path, { recursive: true })

// Block only the isolated renderer, and only during the first case's second load.
// A driver that waits for page-level CDP cleanup will miss the outer deadline.
writeFileSync(
  join(scratch.path, "reader.ts"),
  `
  import { Effect } from "effect"
  import { Reader } from "./resources.ts"
  export default Reader.implement(Effect.sync(() => {
    if (document.body.hasAttribute("data-stall")) {
      const until = performance.now() + 35_000
      while (performance.now() < until) {}
    }
    document.documentElement.dataset.ready = "yes"
  }))
  `,
)
writeFileSync(
  join(scratch.path, "lapel.tests.ts"),
  `
  import { BrowserTest } from "@lapeljs/core/testing"
  import { Effect } from "effect"
  import { Reader } from "./resources.ts"

  const origin = "https://collector.test"
  function scenario(name: string, html: string) {
    return BrowserTest.scenario(name, {
      target: Reader,
      installation: { network: "offline", origins: [origin] },
      uses: { page: BrowserTest.Page },
      run: ({ page }) => Effect.gen(function* () {
        const first = yield* page.open({ url: origin + "/read/start", html: "<p>Start</p>" })
        yield* first.expectScript(Reader)
        yield* first.expectAttached("html[data-ready]")
        const next = yield* page.navigate({ url: origin + "/read/next", html })
        yield* next.expectScript(Reader)
        yield* next.expectAttached("html[data-ready]")
      }),
    })
  }
  export default [
    scenario("Stalled", "<body data-stall>Blocked</body>"),
    scenario("Independent", "<body>Ready</body>"),
  ]
  `,
)

const result = Bun.spawnSync(
  [
    process.execPath,
    join(root, "node_modules/.bin/lapel"),
    "test",
    "--id",
    "Reader",
    "--layer",
    "browser",
    "--json",
  ],
  { cwd: scratch.path, timeout: 25_000, killSignal: "SIGKILL" },
)
assert.equal(result.exitCode, 1, "Expected one failed case before the stalled renderer recovers")
const receipt = JSON.parse(result.stdout.toString())
assert.deepEqual(receipt.failedCases, [1])
assert.equal(receipt.passed, 1)
const [stalled, independent] = receipt.scenarios
assert.equal(stalled.name, "Stalled")
assert.equal(stalled.status, "failed")
assert.equal(stalled.failedStep, "page.navigate")
assert.equal(stalled.steps.at(-1).changed, true)
assert.equal(independent.name, "Independent")
assert.equal(independent.status, "passed")
assert.equal(independent.steps.at(-1).changed, true)
console.log("Chrome discarded the stalled renderer and verified the next installed reader")
