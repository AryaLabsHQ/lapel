import assert from "node:assert/strict"
import { mkdtempDisposable } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium } from "playwright"
import { Panel, Reader, Worker } from "../../../../tests/browser/worker-actions/resources.ts"
import { scriptObserver } from "../../src/cli/script-observer.ts"

const fixture = Extension.make(
  "Marks",
  { name: "Worker actions", version: "1" },
  Effect.gen(function* () {
    yield* Panel
    yield* Reader
    yield* Worker
  }),
)
const entry = new URL("../../../../tests/browser/worker-actions/browser.ts", import.meta.url)
await using temp = await mkdtempDisposable(join(tmpdir(), "lapel-script-proof-"))
const outdir = join(temp.path, "dist")
await Effect.runPromise(build(Extension.at(fixture, entry.href), { outdir }))
await using context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: true,
  offline: true,
  args: [`--disable-extensions-except=${outdir}`, `--load-extension=${outdir}`],
})
context.setDefaultTimeout(5000)
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
const id = new URL(worker.url()).hostname
const article = "https://fixture.test/guide/article"
const other = "https://foreign.test/other"
const spoof = "https://fixture.test/other"
const child = "https://fixture.test/guide/child"
const forged = `<script>
document.documentElement.dataset.reader = "registered"
//# sourceURL=chrome-extension://${id}/content/Reader.js
</script>`
const pages = new Map([
  [article, `<title>Article</title><iframe src="${child}"></iframe>`],
  [other, "<title>Other</title>"],
  [spoof, `${forged}<iframe src="${child}"></iframe>`],
  [child, forged],
])
await context.route(/^https?:/, (route) => {
  const body = pages.get(route.request().url())
  return body ? route.fulfill({ contentType: "text/html", body }) : route.abort()
})
// An authentic extension URL and context still cannot certify other bytes.
{
  const wrong = join(temp.path, "different-build")
  await Bun.write(join(wrong, "content", "Reader.js"), "void 0")
  await using document = await context.newPage()
  await using observer = await scriptObserver(document, id, wrong)
  await document.goto(article)
  await document.locator('html[data-reader="registered"]').waitFor()
  await assert.rejects(observer.expectScript(Reader.id), /execution unavailable/)
}
const page = await context.newPage()
await using observer = await scriptObserver(page, id, outdir)
const register = {
  op: "page.expectAction",
  script: Reader.id,
  action: Worker.Register.id,
  payload: null,
  success: null,
} as const
const registered = () =>
  worker.evaluate(async () => Object.hasOwn(await chrome.storage.local.get(["target"]), "target"))
const clear = () => worker.evaluate(() => chrome.storage.local.remove("target"))

await clear()
await page.goto(article)
await observer.expectScript(Reader.id)
await page.locator('html[data-reader="registered"]').waitFor()
assert.ok(await registered())

// The previous coverage read reset counters. The caller is still live, and only
// a real new registration can restore the record after we remove it.
await clear()
await observer.expectAction(register)
assert.ok(await registered())

// A same-document URL change cannot reuse the earlier proof, even when the
// new URL also matches. Reloading starts a fresh world and fresh execution.
await page.evaluate(() => history.pushState(null, "", location.href))
await assert.rejects(observer.expectAction(register), /execution unavailable/)
await page.reload()
await page.locator('html[data-reader="registered"]').waitFor()
await clear()
await observer.expectAction(register)
assert.ok(await registered())

// Chrome injected the correct script but the worker must deny this origin.
await clear()
await page.goto(other)
await observer.expectScript(Reader.id)
await assert.rejects(observer.expectAction(register), /expected success/)
assert.ok(!(await registered()))

// Forged main- and child-frame URLs have positive coverage and the expected
// marker. Neither a previous injection nor these impostors may earn credit.
await page.goto(spoof)
await page.locator('html[data-reader="registered"]').waitFor()
await page.frameLocator("iframe").locator('html[data-reader="registered"]').waitFor()
await assert.rejects(observer.expectScript(Reader.id), /execution unavailable/)
console.log(
  `Chromium ${context.browser()?.version()} passed installed script evidence and RPC checks`,
)
