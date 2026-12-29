import assert from "node:assert/strict"
import { cp, mkdir, mkdtempDisposable, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { type BrowserContext, chromium, type Page } from "playwright"
import {
  Background,
  NewTab,
  Panel,
  Probe,
  Reporter,
  Viewer as ViewerResource,
} from "./resources.ts"

const root = join(import.meta.dir, "../../..")
await using temp = await mkdtempDisposable(join(tmpdir(), "lapel-surfaces-"))
const publicDir = join(temp.path, "public")
await mkdir(join(publicDir, "fonts"), { recursive: true })
await cp(
  join(root, "site/public/fonts/ibm-plex-mono.woff2"),
  join(publicDir, "fonts/surface.woff2"),
)

const compile = async (name: string, roots: Parameters<typeof Extension.make>[2]) => {
  const outdir = join(temp.path, name)
  const definition = Extension.at(
    Extension.make(
      name,
      { name: `Surfaces ${name}`, version: "1", author: { email: "author@example.test" } },
      roots,
    ),
    import.meta.url,
  )
  const { manifest } = await Effect.runPromise(build(definition, { outdir, publicDir }))
  return { outdir, manifest }
}

async function launch(outdir: string) {
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
    args: [`--disable-extensions-except=${outdir}`, `--load-extension=${outdir}`],
  })
  context.setDefaultTimeout(5000)
  return context
}

const errors: string[] = []
const watch = (page: Page) => page.on("pageerror", (error) => errors.push(error.message))

/** A replaced page stays inert: no action, worker or popup exists unless the project declares it. */
async function newTabOnly() {
  const { outdir, manifest } = await compile("only", NewTab)
  assert.deepEqual(manifest, {
    manifest_version: 3,
    minimum_chrome_version: "106",
    chrome_url_overrides: { newtab: "newtab.html" },
    name: "Surfaces only",
    version: "1",
    author: { email: "author@example.test" },
    permissions: ["storage"],
  })
  await using context = await launch(outdir)
  const first = await context.newPage()
  watch(first)
  await first.goto("chrome://newtab")
  await first.locator("#status", { hasText: "ready" }).waitFor()
  assert.equal(await first.title(), "New Tab <1>")
  assert.deepEqual(
    await first.evaluate(async () => {
      await document.fonts.load("16px Surface")
      return {
        lang: document.documentElement.lang,
        class: document.documentElement.className,
        description: document.querySelector<HTMLMetaElement>("meta[name=description]")?.content,
        background: getComputedStyle(document.body).backgroundColor,
        font: document.fonts.check("16px Surface") && [...document.fonts].length,
      }
    }),
    {
      lang: "en",
      class: "dark",
      description: 'A "quoted" page',
      background: "rgb(12, 34, 56)",
      font: 1,
    },
  )
  assert.equal(context.serviceWorkers().length, 0)

  // A change made in one tab reaches another through its scoped subscription.
  const second = await context.newPage()
  watch(second)
  await second.goto("chrome://newtab")
  await second.locator("#status", { hasText: "ready" }).waitFor()
  await first.getByRole("button", { name: "Theme" }).click()
  await second.locator("#theme", { hasText: "light" }).waitFor()
  assert.deepEqual(await second.evaluate(() => chrome.storage.sync.get(null)), { theme: "light" })
  await first.getByLabel("Note").fill("Buy tea")
  await first.locator("#status", { hasText: "saved" }).waitFor()
  await first.reload()
  await first.locator("#theme", { hasText: "light" }).waitFor()
  assert.equal(await first.getByLabel("Note").inputValue(), "Buy tea")
}

const json = '{"tea":["green","black"]}'

async function route(context: BrowserContext) {
  await context.route(/^https?:/, (route) => {
    const url = new URL(route.request().url())
    if (!url.hostname.endsWith("fixture.test")) return route.abort()
    if (url.pathname.endsWith(".json"))
      return route.fulfill({ contentType: "application/json", body: json })
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><script>window.seen = structuredClone(window.probe ?? null)</script><pre>${json}</pre>`,
    })
  })
}

async function pages() {
  const { outdir, manifest } = await compile(
    "pages",
    Effect.all([Background, NewTab, Panel, ViewerResource, Probe, Reporter]),
  )
  assert.equal(manifest.minimum_chrome_version, "111")
  assert.deepEqual(manifest.content_scripts, [
    {
      matches: ["https://fixture.test/*"],
      js: ["content/Probe.js"],
      run_at: "document_start",
      world: "MAIN",
    },
    {
      matches: ["*://*/*", "file:///*"],
      js: ["content/Reporter.js"],
      run_at: "document_idle",
    },
    { matches: ["<all_urls>"], js: ["content/Viewer.js"], run_at: "document_idle" },
  ])
  assert.equal(manifest.host_permissions, undefined)
  await using context = await launch(outdir)
  await route(context)
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))

  // The page's world runs first and holds no extension API or Lapel global.
  const html = await context.newPage()
  watch(html)
  await html.goto("https://fixture.test/page")
  assert.deepEqual(await html.evaluate(() => Reflect.get(window, "seen")), {
    privileged: false,
    globals: [],
  })
  // The overlay declines an HTML page and leaves it untouched.
  await html.locator("html[data-visit]").waitFor()
  assert.match((await html.locator("html").getAttribute("data-visit")) ?? "", /^\d+$/)
  assert.equal(await html.locator("json-viewer").count(), 0)
  assert.equal(await html.locator("body > pre").textContent(), json)

  // A remote JSON response is replaced, follows settings and restores saved state.
  const remote = await context.newPage()
  watch(remote)
  const address = "https://data.fixture.test/tea.json"
  await remote.goto(address)
  const viewer = remote.locator("json-viewer")
  await viewer.locator("#state", { hasText: "closed plain ready" }).waitFor()
  assert.equal(await viewer.locator("#json").textContent(), json)
  assert.equal(await remote.locator("body > pre").count(), 0)
  await worker.evaluate(() => chrome.storage.sync.set({ showSizes: true }))
  await viewer.locator("#state", { hasText: "closed sizes ready" }).waitFor()
  await viewer.locator("#open").click()
  await viewer.locator("#state", { hasText: "open sizes saved" }).waitFor()
  assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get(null)), {
    [`expansion:${address}`]: { open: true, savedAt: 1 },
  })
  await remote.reload()
  await viewer.locator("#state", { hasText: "open sizes ready" }).waitFor()
  await worker.evaluate(() => chrome.storage.sync.remove("showSizes"))
  await viewer.locator("#state", { hasText: "open plain ready" }).waitFor()

  // The mounted overlay survives a round trip through the back-forward cache.
  await remote.evaluate(() => Reflect.set(window, "kept", true))
  await remote.goto("https://fixture.test/page")
  await remote.goBack({ waitUntil: "commit" })
  assert.equal(await remote.evaluate(() => Reflect.get(window, "kept")), true)
  await viewer.locator("#state", { hasText: "open plain ready" }).waitFor()
  await worker.evaluate(() => chrome.storage.sync.set({ showSizes: true }))
  await viewer.locator("#state", { hasText: "open sizes ready" }).waitFor()

  // A broken view gives the reader the original page back.
  await viewer.locator("#break").click()
  await remote.locator("body > pre").waitFor()
  assert.equal(await remote.locator("body > pre").textContent(), json)
  assert.equal(await viewer.count(), 0)

  // Local files match their own pattern, and the worker accepts the sender.
  const file = join(temp.path, "local.json")
  await writeFile(file, json)
  const local = await context.newPage()
  await local.goto(pathToFileURL(file).href)
  await local.locator("json-viewer #state", { hasText: "closed sizes ready" }).waitFor()
  await local.locator("html[data-visit]").waitFor()
  assert.match((await local.locator("html").getAttribute("data-visit")) ?? "", /^\d+$/)

  // A popup and a new tab coexist.
  const tab = await context.newPage()
  await tab.goto("chrome://newtab")
  await tab.locator("#status", { hasText: "ready" }).waitFor()
  return context.browser()?.version()
}

await newTabOnly()
console.log("New tab surface passed")
const version = await pages()
assert.deepEqual(errors, [])
console.log(
  `Chromium ${version} passed new tab, page world, broad matches, conditional overlay and storage streams`,
)
