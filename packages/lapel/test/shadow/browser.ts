import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium } from "playwright"
import { Overlay } from "./fixture.ts"
import { Private } from "./shared.ts"

using temp = mkdtempDisposableSync(join(import.meta.dir, "lifecycle-"))
const outdir = join(temp.path, "dist")
await Effect.runPromise(
  build(
    Extension.at(
      Extension.make("Demo", { name: "Demo", version: "1" }, Effect.all([Overlay, Private])),
      import.meta.url,
    ),
    { outdir },
  ),
)
await using browser = await chromium.launch({ channel: "chromium" })
const page = await browser.newPage()
page.setDefaultTimeout(5000)
const errors: Error[] = []
page.on("pageerror", (error) => errors.push(error))
await page.route("**/*", (route) =>
  route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
)
await page.goto("https://example.test/")
await page.setContent(`<title>Page</title><style>
  fixture-overlay { display: none !important; pointer-events: auto !important; }
  button { color: red !important; }
</style>`)
await page.evaluate(() => {
  Object.defineProperty(chrome, "runtime", {
    get() {
      const html = document.documentElement
      html.dataset.checks = String(1 + Number(html.dataset.checks ?? 0))
      return { id: "active" }
    },
    configurable: true,
  })
  document.body.remove()
})
const inject = () => page.addScriptTag({ path: join(outdir, "content/Overlay.js") })
const activeEntries = () =>
  page.evaluate(() => {
    document.documentElement.dataset.checks = "0"
    window.dispatchEvent(new PageTransitionEvent("pageshow"))
    return Number(document.documentElement.dataset.checks)
  })
await inject()
const host = page.locator("fixture-overlay")
assert.equal(await host.count(), 0)
await page.evaluate(() => {
  const body = document.createElement("body")
  body.innerHTML = '<button style="position:fixed;inset:50% auto auto 50%">Page button</button>'
  document.documentElement.append(body)
})
const button = host.getByRole("button", { name: "Read Page" })
await button.waitFor()
assert.equal(await page.title(), "Page")
assert.equal(await button.evaluate((el) => getComputedStyle(el).color), "rgb(12, 34, 56)")
assert.equal(await host.evaluate((el) => getComputedStyle(el).pointerEvents), "none")
await button.click({ trial: true })
await page.getByRole("button", { name: "Page button" }).click({ trial: true })
await page.evaluate(() => history.pushState({}, "", "#next"))
await host.getByRole("button", { name: "Read Page#next" }).waitFor()
await inject()
assert.equal(await host.count(), 1)
assert.equal(await page.locator("html").getAttribute("data-stopped"), null)

// Bypass the production injection guard once to exercise the mount's own replacement policy.
await page.evaluate(() => Reflect.deleteProperty(globalThis, Symbol.for("lapel:loaded:Overlay")))
await inject()
await page.locator('html[data-stopped="1"]').waitFor()
await button.waitFor()
assert.equal(await host.count(), 1)
assert.equal(await activeEntries(), 1)
await host.evaluate((el) => el.remove())
await page.locator('html[data-stopped="2"]').waitFor()
assert.equal(await activeEntries(), 0)

// Confirm a live default mount ran its command while hiding its root from page scripts.
await page.addScriptTag({ path: join(outdir, "content/Private.js") })
await page.locator('html[data-mounted="yes"]').waitFor()
const closed = page.locator("private-overlay")
assert.equal(await closed.evaluate((el) => el.shadowRoot), null)
assert.equal(await page.getByText("Widget rendered").count(), 0)
await closed.evaluate((el) => el.remove())
assert.equal(await activeEntries(), 0)

await page.evaluate(() => Reflect.deleteProperty(globalThis, Symbol.for("lapel:loaded:Overlay")))
await inject()
await button.waitFor()
await page.evaluate(() => {
  Object.defineProperty(chrome, "runtime", { value: { id: "" } })
  window.dispatchEvent(new PageTransitionEvent("pageshow"))
  if (document.querySelector("fixture-overlay")) throw new Error("Revoked overlay still visible")
})
await page.locator('html[data-stopped="3"]').waitFor()
assert.deepEqual(errors, [])
console.log(
  `Chromium ${browser.version()} verified closed and open overlays, navigation, replacement, detach and revocation`,
)
