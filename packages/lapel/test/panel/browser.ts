import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium } from "playwright"
import { Panel } from "./fixture.ts"

using temp = mkdtempDisposableSync(join(import.meta.dir, "lifecycle-"))
const outdir = join(temp.path, "dist")
const extension = Extension.make("Demo", { name: "Demo", version: "1" }, Panel)
const graph = await Effect.runPromise(build(extension, { outdir }))
assert.deepEqual(graph.manifest.permissions, [])
await using browser = await chromium.launch({ channel: "chromium" })
const page = await browser.newPage()
page.setDefaultTimeout(5000)
const errors: Error[] = []
page.on("pageerror", (error) => errors.push(error))
await page.route("**/*", (route) => {
  const file = new URL(route.request().url()).pathname.slice(1)
  return ["popup.html", "popup.js", "popup.css"].includes(file)
    ? route.fulfill({ path: join(outdir, file) })
    : route.abort()
})
await page.goto("https://fixture.test/popup.html")
await page.getByText("Recovered").waitFor()
const root = page.locator("#root")
assert.equal(await root.evaluate((el) => getComputedStyle(el).color), "rgb(12, 34, 56)")
await page.locator('html[command-started="1"][subscription-started="1"]').waitFor()
await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
await page.locator('html[command-stopped="1"][subscription-stopped="1"]').waitFor()
assert.equal(await root.innerHTML(), "")
assert.deepEqual(errors, [])
console.log(
  `Chromium ${browser.version()} recovered a command defect and released the popup and its subscription`,
)
