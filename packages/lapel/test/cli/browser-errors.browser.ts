import assert from "node:assert/strict"
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { openBrowser } from "../../src/cli/browser-driver.ts"
import { observeChromeErrors } from "../../src/cli/browser-errors.ts"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { validFailures } from "../../src/cli/failure.ts"
import { sourceRevision } from "../../src/cli/revision.ts"
import { caseResults, runTests, testRefs } from "../../src/cli/tests.ts"

const scratch = join(import.meta.dir, "../../../../.lapel")
mkdirSync(scratch, { recursive: true })
using tmp = mkdtempDisposableSync(join(scratch, "browser-errors-"))
const entry = join(tmp.path, "extension.ts")
const write = (name: string, body: string) => writeFileSync(join(tmp.path, name), body)
write("extension.ts", "")
write(
  "manifest.json",
  JSON.stringify({
    manifest_version: 3,
    name: "Observed",
    version: "1",
    action: { default_popup: "popup.html" },
    background: { service_worker: "worker.js" },
    content_scripts: [{ matches: ["https://*.fixture.test/*"], js: ["content.js"] }],
  }),
)
write("worker.js", 'console.error("private-startup", { secret: "worker" })')
write(
  "content.js",
  `
  console.warn("private-warning")
  if (document.querySelector("#content")) throw Error("private-content")
  if (document.querySelector("#reject")) Promise.reject(Error("private-rejection"))
`,
)
write("popup.html", '<button>Ready</button><script src="popup.js"></script>')
write(
  "popup.js",
  'document.querySelector("button").onclick = () => console.assert(false,"private-assertion")',
)
write(
  "lapel.tests.ts",
  `
  import { Effect } from "effect"
  import { BrowserTest as T, chrome } from "@lapeljs/core/testing"
  const target = {id:"Test"}
  export default [
    ...["startup","content","reject","clean"].map(name=>T.scenario(name,{
      source:import.meta.url,target,uses:{page:T.Page,popup:T.Popup},
      run:({page,popup})=>Effect.gen(function*(){
        yield* page.open({html:'<p id="'+name+'">private-fixture</p>'})
        yield* popup.open(target)
        yield* popup.expectText("button","Ready")
      })
    })),
    chrome("Test", import.meta.url, { html:"<p>fixture</p>",click:"button",expect:{selector:"button",text:"Ready"} })
  ]
`,
)
const tests = await testRefs(entry)
const revision = sourceRevision(entry)
{
  await using session = await openBrowser("chrome", tmp.path, false, [], tests)
  const run = (layer: string) => runTests({ entry, session, revision, tests, id: "Test", layer })
  const browser = await run("browser")
  const popup = await run("chrome")
  assert.deepEqual(browser.failedCases, [1, 2, 3])
  assert.deepEqual(
    browser.failures?.map((f) => f.browserError),
    [
      { context: "worker", kind: "console.error" },
      { context: "page", kind: "exception" },
      { context: "page", kind: "rejection" },
    ],
  )
  assert.deepEqual(popup.failedCases, [1])
  assert.deepEqual(popup.failures?.[0]?.browserError, { context: "popup", kind: "console.assert" })
  assert.equal(popup.clipboardAttempts, 0)
  for (const group of [browser, popup]) {
    const refs = tests.filter((t) => t.layer === group.layer)
    assert.ok(validFailures(group, refs, "chrome"))
    assert.equal(validFailures(group, refs, "firefox"), false)
    assert.doesNotMatch(
      JSON.stringify(group),
      /private|secret|fixture\.test|chrome-extension|worker\.js|popup\.js|content\.js/,
    )
  }
  assert.throws(() =>
    caseResults([{ category: "defect", browserError: { context: "page", kind: "exception" } }]),
  )
  // Watching a worker must not prevent deliberate shutdown.
  await using lifecycle = await session.scenario()
  await lifecycle.step({ op: "page.open", html: "<p>clean</p>" })
  await lifecycle.step({ op: "background.terminate" })
}
{
  await using context = await launchBrowser(true)
  const browser = context.browser()
  assert.ok(browser)
  await using errors = await observeChromeErrors(context)
  const cdp = await browser.newBrowserCDPSession()
  const { id } = await cdp.send("Extensions.loadUnpacked", { path: tmp.path })
  const other = id === "a".repeat(32) ? "b".repeat(32) : "a".repeat(32)
  errors.loaded(other)
  await using page = await context.newPage()
  await page.setContent(`<script>console.error("private"); throw Error("private")
  //# sourceURL=chrome-extension://${other}/popup.js
  </script>`)
  const result = await errors.fixture(async () => {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker", { timeout: 5000 }))
    await worker.evaluate(() => console.error("unrelated"))
    return { passed: true, attempts: 0, stale: false }
  })
  assert.equal(result.passed, true)

  // A dev session may have old worker failures and tabs from another test.
  await page.goto(`chrome-extension://${id}/popup.html`)
  await using dev = await observeChromeErrors(context)
  dev.loaded(id)
  const fixture = { passed: true, attempts: 0, stale: false }
  const clean = await dev.fixture(async () => {
    await page.evaluate(() => console.error("private-unrelated-tab"))
    return fixture
  })
  assert.equal(clean.passed, true)
  const worker = context.serviceWorkers()[0]
  assert.ok(worker)
  const current = await dev.fixture(async () => {
    await worker.evaluate(() => console.error("private-fresh"))
    return fixture
  })
  assert.deepEqual(current.browserError, { context: "worker", kind: "console.error" })
  assert.equal(current.passed, false)
}
console.log(
  "Chrome attributed redacted errors to workers, content scripts and toolbar bubbles, isolating later cases and ignoring unrelated worlds",
)
