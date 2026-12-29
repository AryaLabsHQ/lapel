import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium } from "playwright"
import { Direct } from "./direct.ts"
import { Overlay } from "./fixture.ts"
import { Prepared } from "./prepared.ts"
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
const prepared = join(temp.path, "prepared")
await Effect.runPromise(
  build(
    Extension.at(
      Extension.make("Demo", { name: "Demo", version: "1" }, Effect.all([Prepared, Direct])),
      import.meta.url,
    ),
    { outdir: prepared },
  ),
)
const original = '<p>Original</p> text <button id="keep">Keep</button>'
/** A fresh document with its own nodes and listeners, then the compiled entry. */
async function prepare(mode: string, script = "Prepared") {
  await page.goto("https://example.test/")
  await page.evaluate(
    ({ mode, original }) => {
      document.documentElement.dataset.mode = mode
      document.body.innerHTML = original
      const nodes = [...document.body.childNodes]
      document.querySelector("#keep")?.addEventListener("click", (event) => {
        if (event.currentTarget instanceof HTMLElement) event.currentTarget.dataset.clicked = ""
      })
      Object.assign(window, {
        intact: () =>
          document.body.childNodes.length === nodes.length &&
          nodes.every((node, index) => document.body.childNodes[index] === node),
      })
      // Each liveness check of a running entry reads the runtime once.
      Object.defineProperty(chrome, "runtime", {
        get() {
          const html = document.documentElement
          html.dataset.checks = String(1 + Number(html.dataset.checks ?? 0))
          return { id: "active" }
        },
        configurable: true,
      })
    },
    { mode, original },
  )
  await page.addScriptTag({ path: join(prepared, `content/${script}.js`) })
}
const intact = () => page.evaluate(() => Reflect.get(window, "intact")() as boolean)
const overlay = page.locator("prepared-overlay")
const released = page.locator("html[data-released]")
const revoke = () =>
  page.evaluate(() => {
    Object.defineProperty(chrome, "runtime", { value: { id: "" }, configurable: true })
    window.dispatchEvent(new PageTransitionEvent("pageshow"))
  })

// Declining or failing to prepare leaves the page alone and ends the entry.
for (const mode of ["decline", "defect"]) {
  await prepare(mode)
  await released.waitFor()
  assert.equal(await overlay.count(), 0, mode)
  assert.equal(await intact(), true, mode)
  assert.equal(await activeEntries(), 0, mode)
}

await prepare("pending")
assert.equal(await activeEntries(), 1)
assert.equal(await overlay.count(), 0)
assert.equal(await intact(), true)
assert.equal(await released.count(), 0)
await revoke()
await page.locator("html[data-interrupted][data-released]").waitFor()
assert.equal(await overlay.count(), 0)
assert.equal(await intact(), true)

await prepare("Replaced")
await overlay.getByRole("button", { name: "Replaced" }).waitFor()
assert.equal(await page.evaluate(() => document.body.childNodes.length), 1)
assert.equal(await page.locator("#keep").count(), 0)
await revoke()
await released.waitFor()
assert.equal(await overlay.count(), 0)
assert.equal(await intact(), true)
await page.locator("#keep").click()
assert.equal(await page.locator("#keep").getAttribute("data-clicked"), "")

// A view that fails on its first render or later gives the original nodes back.
for (const mode of ["explode", "Break"]) {
  await prepare(mode)
  if (mode === "Break") await overlay.getByRole("button", { name: mode }).click()
  await released.waitFor()
  assert.equal(await overlay.count(), 0, mode)
  assert.equal(await intact(), true, mode)
}

// The same holds without a preparation step.
const direct = page.locator("direct-overlay")
for (const mode of ["explode", "Break"]) {
  await prepare(mode, "Direct")
  if (mode === "Break") await direct.getByRole("button", { name: mode }).click()
  await page.locator("#keep").waitFor()
  assert.equal(await direct.count(), 0, mode)
  assert.equal(await intact(), true, mode)
  assert.equal(await activeEntries(), 0, mode)
}

// An entry that runs while the page is still loading replaces all of it, not only the start.
await page.route("https://example.test/loading*", (route) =>
  route.request().url().endsWith(".js")
    ? route.fulfill({ path: join(prepared, "content/Prepared.js") })
    : route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html data-mode="Loading"><script>
          Object.defineProperty(chrome, "runtime", { value: { id: "active" }, configurable: true })
        </script><body><p>First</p><script src="/loading.js"></script><p>Last</p></body></html>`,
      }),
)
await page.goto("https://example.test/loading")
await overlay.getByRole("button", { name: "Loading" }).waitFor()
assert.equal(await page.evaluate(() => document.body.childNodes.length), 1)
await revoke()
await released.waitFor()
assert.deepEqual(await page.locator("body > p").allTextContents(), ["First", "Last"])

// A site that rewrites its own body keeps what it wrote.
await prepare("Rewritten")
await overlay.getByRole("button", { name: "Rewritten" }).waitFor()
await page.evaluate(() => {
  document.body.innerHTML = "<p>Newer</p>"
})
await released.waitFor()
assert.equal(await page.evaluate(() => document.body.innerHTML), "<p>Newer</p>")
assert.deepEqual(
  errors.filter(({ message }) => message !== "Broken view"),
  [],
)
console.log(
  `Chromium ${browser.version()} verified closed and open overlays, navigation, replacement, detach, revocation and prepared page placement`,
)
