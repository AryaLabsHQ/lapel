import assert from "node:assert/strict"
import { mkdtempDisposable } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium, type Page } from "playwright"
import { waitFor } from "../runtime-chrome.ts"
import { Lens, Loader, Reader, Viewer } from "./resources.ts"

const fixture = Extension.make(
  "Activation",
  { name: "Activation", version: "1" },
  Effect.gen(function* () {
    yield* Viewer
    yield* Lens
    yield* Reader
    yield* Loader
  }),
)
await using temp = await mkdtempDisposable(join(tmpdir(), "lapel-activation-"))
const outdir = join(temp.path, "dist")
await Effect.runPromise(build(Extension.at(fixture, import.meta.url), { outdir }))
await using context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: true,
  offline: true,
  args: [`--disable-extensions-except=${outdir}`, `--load-extension=${outdir}`],
})
context.setDefaultTimeout(5000)
const html = `<!doctype html><script>
  const marks = document.documentElement.dataset
  addEventListener("keydown", (event) => {
    marks.pageKeys = ((marks.pageKeys ?? "") + " " + event.code).trim()
  }, true)
</script><button id="first">First</button><button id="second">Second</button>`
await context.route(/^https?:/, (route) => {
  const { origin, pathname } = new URL(route.request().url())
  if (origin !== "https://fixture.test") return route.abort()
  return pathname === "/data.json"
    ? route.fulfill({ contentType: "application/json", body: '{"answer":42}' })
    : route.fulfill({ contentType: "text/html", body: html })
})
const marks = (page: Page) => page.evaluate(() => ({ ...document.documentElement.dataset }))
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
const manifest = await worker.evaluate(() => chrome.runtime.getManifest())
assert.deepEqual(manifest.permissions, ["scripting", "storage"])
assert.equal(manifest.web_accessible_resources, undefined)
assert.deepEqual(
  manifest.content_scripts?.map(({ js }) => js),
  [["content/Lens.js"], ["content/Reader.js"], ["content/Viewer.js"]],
)

// An ordinary page closes the viewer at once. It runs the checks and none of the full scripts' modules.
const page = await context.newPage()
await page.goto("https://fixture.test/read/article")
await page.locator('html[data-viewer="closed"]').waitFor()
const ordinary = { clicks: "listening", detected: "1", viewer: "closed" }
assert.deepEqual(await marks(page), ordinary)

// A page cannot start the script with a synthetic event.
await page.evaluate(() =>
  window.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, code: "KeyG" })),
)
await page.keyboard.press("KeyA")
assert.deepEqual(await marks(page), {
  ...ordinary,
  pageKeys: "KeyG KeyA",
})

// The first real shortcut starts the lens during the same event. Later ones reuse it.
await page.keyboard.press("Alt+KeyG")
await page.keyboard.press("Alt+KeyG")
const pressed = "keydown:KeyG keyup:KeyG keyup:AltLeft"
assert.deepEqual(await marks(page), {
  ...ordinary,
  pageKeys: "KeyG KeyA",
  lens: "open",
  lensModule: "1",
  lensKeys: `keydown:AltLeft ${pressed} keydown:AltLeft ${pressed}`,
})

// Stop the worker first. Clicks that arrive while it wakes must reach the reader in order.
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
await page.locator("#first").click()
await page.locator("#second").click()
await page.locator("html[data-saved]").waitFor()
await page.locator("#first").click()
const reading = await marks(page)
assert.equal(reading.readerModule, "1")
assert.equal(reading.reader, "open")
assert.equal(reading.seen, "first second first")

// The page can neither read the separate file nor see the handoff.
const file = new URL("content/Reader.full.js", worker.url()).href
assert.equal(
  await page.evaluate(
    (url) =>
      fetch(url).then(
        () => "read",
        () => "blocked",
      ),
    file,
  ),
  "blocked",
)
assert.deepEqual(
  await page.evaluate(() =>
    Object.getOwnPropertySymbols(globalThis).filter((key) => key.description?.startsWith("lapel")),
  ),
  [],
)

// The worker checks the page again. Leaving the declared matches ends the script without injection.
await page.goto("https://fixture.test/read/other")
await page.locator('html[data-clicks="listening"]').waitFor()
await page.evaluate(() => history.pushState(null, "", "/elsewhere"))
await page.locator("#first").click()
await page.locator('html[data-clicks="released"]').waitFor()
assert.equal((await marks(page)).readerModule, undefined)

// Only the JSON response runs the viewer.
await page.goto("https://fixture.test/data.json")
await page.locator("json-viewer").getByText('Viewing {"answer":42} 0').click()
await page.locator("json-viewer").getByText('Viewing {"answer":42} 1').waitFor()
const viewing = await marks(page)
assert.equal(viewing.viewerModule, "1")
assert.equal(viewing.viewer, undefined)

// A revoked extension releases the retained listener, so the page gets its keys back.
await page.goto("https://fixture.test/")
await page.keyboard.press("Alt+KeyG")
assert.equal((await marks(page)).lens, "open")
const active = context.serviceWorkers()[0] ?? worker
await active.evaluate(() => chrome.runtime.reload()).catch(() => {})
await page.locator('html[data-lens="closed"]').waitFor()
await page.keyboard.press("Alt+KeyG")
const revoked = await marks(page)
assert.equal(revoked.pageKeys, "AltLeft KeyG")
assert.equal(revoked.lensModule, "1")
console.log(
  `Chromium ${context.browser()?.version()} passed cheap rejection, same-event activation, worker loading and revocation`,
)
