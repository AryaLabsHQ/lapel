import assert from "node:assert/strict"
import { mkdtempDisposable } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium } from "playwright"
import { waitFor } from "../runtime-chrome.ts"
import { Panel, Reader, Worker } from "./resources.ts"

const fixture = Extension.make(
  "Marks",
  { name: "Worker actions", version: "1" },
  Effect.gen(function* () {
    yield* Panel
    yield* Reader
    yield* Worker
  }),
)
await using temp = await mkdtempDisposable(join(tmpdir(), "lapel-worker-actions-"))
const outdir = join(temp.path, "dist")
await Effect.runPromise(build(Extension.at(fixture, import.meta.url), { outdir }))
await using context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: true,
  offline: true,
  args: [`--disable-extensions-except=${outdir}`, `--load-extension=${outdir}`],
})
context.setDefaultTimeout(5000)
const article = "https://fixture.test/article"
const foreign = "https://foreign.test/other"
const pages = new Map([
  [article, "<title>Article</title>"],
  [foreign, "<title>Other</title>"],
])
await context.route(/^https?:/, (route) => {
  const body = pages.get(route.request().url())
  return body ? route.fulfill({ contentType: "text/html", body }) : route.abort()
})
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
const manifest = await worker.evaluate(() => chrome.runtime.getManifest())
assert.deepEqual(manifest.permissions, ["storage"])
assert.ok(manifest.action?.default_popup)
const popupURL = new URL(manifest.action.default_popup, worker.url()).href
const page = await context.newPage()
await page.goto(article)
await page.locator('html[data-reader="registered"]').waitFor()

// Stop the actual service worker. The first popup command must wake it and get a reply.
const session = await context.newCDPSession(page)
let versionId = ""
let status = ""
session.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
  const version = versions.find((item) => item.scriptURL === worker.url())
  if (version) {
    versionId = version.versionId
    status = version.runningStatus
  }
})
await session.send("ServiceWorker.enable")
await waitFor("worker startup", async () => status === "running")
await session.send("ServiceWorker.stopWorker", { versionId })
await waitFor("worker shutdown", async () => status === "stopped")

// Open the installed popup page without sending input to the desktop.
const popup = await context.newPage()
await popup.goto(popupURL)
await waitFor("worker restart", async () => status === "running")
await popup.getByText("Article 1", { exact: true }).waitFor()
assert.equal(await page.locator("html").getAttribute("data-mark"), "marked")

// Neither an exact URL in a subframe nor a different URL in the same extension is the popup.
await popup.evaluate((url) => {
  const frame = document.createElement("iframe")
  frame.src = url
  document.body.append(frame)
}, popupURL)
await popup.frameLocator("iframe").getByText("TransportError", { exact: true }).waitFor()
await popup.goto(`${popupURL}?other`)
await popup.getByText("TransportError", { exact: true }).waitFor()
assert.equal(await page.locator("html").getAttribute("data-count"), "1")
await popup.goto(popupURL)
await popup.getByText("Article 2", { exact: true }).waitFor()

// The new document runs the same reader but cannot register. Never fall back to the frame.
await page.goto(foreign)
await page.locator('html[data-reader="TransportError"]').waitFor()
await popup.reload()
await popup.getByText("send", { exact: true }).waitFor()
assert.equal(await page.locator("html").getAttribute("data-mark"), null)
console.log(
  `Chromium ${context.browser()?.version()} passed cold worker actions, sender checks and stale document rejection`,
)
