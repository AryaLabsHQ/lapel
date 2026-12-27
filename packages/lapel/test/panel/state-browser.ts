import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { chromium } from "playwright"
import { Panel, Worker } from "./state-resources.ts"

using temp = mkdtempDisposableSync(join(import.meta.dir, "offline-worker-"))
const outdir = join(temp.path, "dist")
const extension = Extension.at(
  Extension.make("Demo", { name: "Demo", version: "1" }, Effect.all([Panel, Worker])),
  import.meta.url,
)
await Effect.runPromise(build(extension, { outdir }))
await using context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: true,
  offline: true,
  args: [`--disable-extensions-except=${outdir}`, `--load-extension=${outdir}`],
})
context.setDefaultTimeout(6000)
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
const url = new URL("popup.html", worker.url()).href
const writer = await context.newPage()
await writer.goto(url)
await writer.getByText("Success 1").waitFor()
const reader = await context.newPage()
await reader.goto(url)
await reader.getByText("Success 1").waitFor()
assert.deepEqual(await reader.evaluate(() => [navigator.onLine, document.visibilityState]), [
  false,
  "visible",
])
await writer.getByRole("button", { name: "Save" }).click()
await writer.getByText("Success 2").waitFor()
await reader.getByText("Success 2").waitFor()
assert.deepEqual(await reader.evaluate(() => [navigator.onLine, document.visibilityState]), [
  false,
  "visible",
])
console.log(
  `Chromium ${context.browser()?.version()} observed a worker write from a second popup while offline`,
)
