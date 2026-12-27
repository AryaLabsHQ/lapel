import assert from "node:assert/strict"
import { mkdtempDisposable } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium } from "playwright"
import { Reader } from "./reader.ts"

await using temp = await mkdtempDisposable(join(tmpdir(), "lapel-navigation-"))
const outdir = join(temp.path, "dist")
await Effect.runPromise(
  build(Extension.make("Nav", { name: "Watch", version: "1" }, Reader), { outdir }),
)
await using context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: true,
  offline: true,
  args: [`--disable-extensions-except=${outdir}`, `--load-extension=${outdir}`],
})
context.setDefaultTimeout(5000)
const origin = "https://fixture.test"
await context.route(/^https?:/, (route) => {
  const url = new URL(route.request().url())
  if (url.origin !== origin) return route.abort()
  if (url.pathname === "/empty") {
    return route.fulfill({ status: 204 })
  }
  if (url.pathname === "/attachment")
    return route.fulfill({
      headers: { "Content-Disposition": "attachment; filename=fixture.txt" },
      body: "fixture",
    })
  return route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Reader</p>" })
})

const page = await context.newPage()
await page.goto(`${origin}/direct`)
await page.locator("html[data-events]").waitFor()
const click = (path: string) =>
  page.evaluate((href) => {
    const link = document.createElement("a")
    link.href = href
    if (href === "/download") link.download = ""
    document.body.append(link)
    link.click()
  }, path)
const events = () =>
  page.evaluate(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0))
    const { dataset } = document.documentElement
    const value = dataset.events?.trim()
    dataset.events = ""
    return value
  })

for (const path of ["/download", "/attachment"]) {
  const download = page.waitForEvent("download")
  await click(path)
  await download
  assert.equal(await events(), path === "/download" ? "" : "intent:/direct")
}

const [response] = await Promise.all([page.waitForResponse(`${origin}/empty`), click("/empty")])
assert.equal(response.status(), 204)
assert.equal(await events(), "intent:/direct")

// A normal link can become an in-document transition after the observer runs.
// The reader must be able to mark private links while the old URL is still current.
await page.evaluate(() => {
  navigation.addEventListener(
    "navigate",
    (event) =>
      event.intercept({
        handler: async () => {
          document.documentElement.dataset.events += "render "
        },
      }),
    { once: true },
  )
})
await click("/public")
assert.equal(await events(), "intent:/direct before:/public render after:/public")
await page.evaluate(() => history.pushState({}, "", "/profile"))
assert.equal(await events(), "intent:/public before:/public after:/profile")
await page.evaluate(() => navigation.updateCurrentEntry({ state: { tab: "photos" } }))
assert.equal(await events(), "")
await page.evaluate(() => {
  navigation.addEventListener("navigate", (event) => event.preventDefault(), { once: true })
  location.hash = "cancel"
})
assert.equal(page.url(), `${origin}/profile`)
assert.equal(await events(), "intent:/profile before:/profile after:/profile")
await page.evaluate(async () => {
  navigation.addEventListener(
    "navigate",
    (event) =>
      event.intercept({
        precommitHandler: async (controller) => controller.redirect(location.href),
      }),
    { once: true },
  )
  await navigation.navigate("#redirect").finished
})
assert.equal(page.url(), `${origin}/profile`)
assert.equal(await events(), "intent:/profile before:/profile after:/profile")
console.log(
  `Chromium ${context.browser()?.version()} verified no-op responses, intercepted links, History API navigation and precommit redirects`,
)
