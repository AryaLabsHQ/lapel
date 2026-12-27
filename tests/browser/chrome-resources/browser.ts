import assert from "node:assert/strict"
import { mkdtempDisposable } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium } from "playwright"
import { waitFor } from "../runtime-chrome.ts"
import { Idle } from "./idle.ts"
import { Panel } from "./popup.ts"
import { Start } from "./start.ts"
import { Capture } from "./worker.ts"

const fixture = Extension.make(
  "Reader",
  { name: "Chrome resources", version: "1" },
  Effect.gen(function* () {
    yield* Capture
    yield* Start
    yield* Idle
    yield* Panel
  }),
)
await using temp = await mkdtempDisposable(join(tmpdir(), "lapel-resources-"))
const outdir = join(temp.path, "dist")
await Effect.runPromise(build(fixture, { outdir }))
await using context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${outdir}`, `--load-extension=${outdir}`],
})
context.setDefaultTimeout(5000)
await context.route(/^https?:/, (route) => {
  if (new URL(route.request().url()).origin !== "https://fixture.test") return route.abort()
  return route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><script>
      const marks = document.documentElement.dataset
      marks.firstScript = marks.start ?? "absent"
      document.addEventListener("DOMContentLoaded", () => { marks.parsed = "ready" })
    </script><p>Fixture</p>`,
  })
})
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
const popupPath = await worker.evaluate(() => chrome.runtime.getManifest().action?.default_popup)
assert.ok(popupPath)
const decoy = await context.newPage()
await decoy.goto("https://fixture.test/other")
await waitFor("initial navigation", () =>
  worker.evaluate(async (url) => (await chrome.storage.local.get("url")).url === url, decoy.url()),
)
const boot = await worker.evaluate(async () => (await chrome.storage.local.get("boot")).boot)
assert.ok(boot)

// Observe a full stop before navigating. A reload of a still-running worker can mask late listeners.
const page = await context.newPage()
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
await page.goto("https://fixture.test/read/article")
await waitFor("worker restart", async () => status === "running")
await page.locator("html[data-idle]").waitFor()
assert.deepEqual(await page.evaluate(() => ({ ...document.documentElement.dataset })), {
  start: "loading",
  firstScript: "loading",
  parsed: "ready",
  idle: "ready",
})

// Use the installed action's extension page so the check needs no desktop input.
// A page cannot tear down the isolated listener before the popup writes.
await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
const popup = await context.newPage()
await popup.goto(new URL(popupPath, worker.url()).href)
await popup.waitForFunction(
  async (url) => (await chrome.storage.local.get("url")).url === url,
  page.url(),
)
const nextBoot = await popup.evaluate(async () => (await chrome.storage.local.get("boot")).boot)
assert.ok(nextBoot)
assert.notEqual(nextBoot, boot)
await page.locator('html[data-popup="open"]').waitFor()
const root = popup.locator("#root")
assert.equal(await root.textContent(), "Reading")
assert.equal(await root.evaluate((element) => getComputedStyle(element).color), "rgb(12, 34, 56)")
await popup.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
await page.locator('html[data-popup="closed"]').waitFor()
assert.equal(await root.textContent(), "")
assert.deepEqual(await decoy.evaluate(() => ({ ...document.documentElement.dataset })), {
  firstScript: "absent",
  parsed: "ready",
})
console.log(
  `Chromium ${context.browser()?.version()} passed cold navigation, automatic scripts and popup lifecycle`,
)
