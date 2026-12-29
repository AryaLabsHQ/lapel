import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium, type Page } from "playwright"
import extension from "./extension.ts"

using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-deferred-"))
const outdir = join(temp.path, "dist")
const source = pathToFileURL(join(import.meta.dir, "extension.ts")).href
const { manifest } = await Effect.runPromise(build(Extension.at(extension, source), { outdir }))
assert.deepEqual(manifest.permissions, ["storage"])

await using context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${outdir}`, `--load-extension=${outdir}`],
})
context.setDefaultTimeout(5000)

const workers = (page: Page) => page.workers().map((worker) => new URL(worker.url()).pathname)
const result = (page: Page, text: string) => page.locator("#result", { hasText: text }).waitFor()
const click = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click()

const errors: string[] = []
const page = await context.newPage()
// Extension files have no resource timing entries, so follow the requests themselves.
const requests: string[] = []
page.on("request", (request) =>
  requests.push(new URL(request.url()).pathname.replace(/-\w+\.js$/, "")),
)
/** Files requested since the last call. */
const requested = () => requests.splice(0).sort()
page.on("pageerror", (error) => errors.push(error.message))
page.on("console", (message) => message.type() === "error" && errors.push(message.text()))
await page.goto("chrome://newtab")
await result(page, "ready")
assert.equal(await page.locator("#count").textContent(), "4 words")
assert.deepEqual(
  requested(),
  ["/newtab.css", "/newtab.html", "/newtab.js", "/newtab/generated"],
  "Nothing optional loads with the page",
)
assert.deepEqual(workers(page), [], "The worker waits for a call")

await click(page, "highlight")
await result(page, "keyword string")
assert.deepEqual(workers(page), ["/compute/Highlighter.js"])
assert.deepEqual(requested(), ["/compute/Highlighter.js"])
await page.getByLabel("Code").fill("synchronized")
await click(page, "highlight")
await result(page, "keyword")
assert.equal(workers(page).length, 1, "Calls share one worker")

// An abandoned call is interrupted in the worker, which keeps serving others.
await click(page, "wait")
await result(page, "interrupted 1")
await click(page, "die")
await result(page, "ActionDefect")
assert.equal(workers(page).length, 1, "A defect leaves the worker running")

// A crash fails its call once. The next call gets a fresh worker with none of the old state.
const [crashing] = page.workers()
assert.ok(crashing)
const crashed = new Promise((resolve) => crashing.once("close", resolve))
await click(page, "crash")
await result(page, "TransportError")
await crashed
assert.deepEqual(requested(), [], "A crash alone starts nothing")
await click(page, "wait")
await result(page, "interrupted 1")
assert.deepEqual(requested(), ["/compute/Highlighter.js"])

await click(page, "details")
const details = page.locator("#details")
await details.getByText("details-from-lazy-module 1 words").waitFor()
await details.locator("output", { hasText: "1 spans" }).waitFor()
assert.equal(
  await details.evaluate((node) => getComputedStyle(node).color),
  "rgb(12, 34, 56)",
  "The page's stylesheet covers the lazy component",
)
assert.deepEqual(requested(), ["/newtab/details"])
await click(page, "Close")
await result(page, "dismissed")

await click(page, "export")
await result(page, "exported-by-lazy-module 1 words")
assert.deepEqual(requested(), ["/newtab/exporter"])
assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(null)), { exported: 12 })
// Chromium reports the deliberate crash and nothing else.
assert.ok(
  errors.every((message) => message.includes("The worker crashed")),
  errors.join("\n"),
)

// Each page owns its worker, and closing the page ends it.
const [worker] = page.workers()
assert.ok(worker)
const other = await context.newPage()
await other.goto("chrome://newtab")
await result(other, "ready")
assert.deepEqual(workers(other), [])
const closed = new Promise((resolve) => worker.once("close", resolve))
await page.close()
await closed

const popup = await context.newPage()
await popup.goto(new URL("popup.html", other.url()).href)
await result(popup, "1, TransportError, 2, exported-by-lazy-module 2 words")
console.log(
  `Chromium ${context.browser()?.version()} deferred two modules and ran a compute worker from a new tab and a popup`,
)
