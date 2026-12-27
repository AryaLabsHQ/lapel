import assert from "node:assert/strict"
import { mkdtempDisposable } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { fixturePermissions } from "../../src/cli/fixture-document.ts"
import { fixtureNetwork } from "../../src/cli/fixture-network.ts"
import { installedPackage } from "../../src/cli/installed-package.ts"
import { installedPage } from "../../src/cli/installed-page.ts"
import { requireOffline } from "../../src/cli/installed-scenario.ts"
import { openToolbar } from "../../src/cli/test-chrome.ts"

requireOffline("chrome")
const origin = "https://fixture.test"
const decoy = { url: "https://other.test/", html: "<p>Decoy</p>", expectAbsent: ".overlay" }
const loopback = "http://127.0.0.1:17381"
const route = { url: `${loopback}/rpc`, method: "POST" } as const
const installation = {
  network: "offline",
  origins: [origin, "https://other.test", loopback],
} as const

await using scratch = await mkdtempDisposable(join(tmpdir(), "lapel-fixture-"))
await Bun.write(
  join(scratch.path, "manifest.json"),
  JSON.stringify({
    manifest_version: 3,
    name: "Offline",
    version: "1",
    action: { default_popup: "popup.html" },
    background: { service_worker: "worker.js" },
    permissions: ["tabs", "webNavigation"],
    host_permissions: ["http://127.0.0.1/*"],
  }),
)
await Bun.write(
  join(scratch.path, "worker.js"),
  "chrome.webNavigation.onCommitted.addListener(() => {})",
)
await Bun.write(
  join(scratch.path, "popup.html"),
  '<!doctype html><iframe src="child.html"></iframe>',
)
await Bun.write(join(scratch.path, "child.html"), "<!doctype html><p>Child frame</p>")
await using context = await launchBrowser(true)
context.setDefaultTimeout(4000)
await context.route(/^https?:/, (route) => route.abort())
await using pkg = await installedPackage(context, scratch.path, installation)
const network = await fixtureNetwork(context, installation, () => pkg.id)
await using doc = await installedPage(context, pkg, installation)
const url = `${origin}/article`
const item = `${origin}/item`
await doc.step({
  op: "page.open",
  url,
  decoy,
  fragment: "#:~:text=Synthetic",
  html: '<main>Synthetic <a>Saved</a></main><iframe srcdoc="Child"></iframe><script>document.body.dataset.time = Date.now()</script>',
  viewport: { width: 800, height: 480 },
  media: { reducedMotion: "reduce" },
  time: 1700000000000,
  responses: [
    { url: item, json: { visible: true } },
    { url: `${item}/error`, status: 503, json: null },
    { url: `${item}/refuse`, unavailable: true },
  ],
})
const page = doc.active()
await assert.rejects(
  doc.step({
    op: "page.navigate",
    url,
    fragment: "#:~:text=Changed",
    html: "<p>Changed</p>",
    viewport: { width: 240, height: 240 },
  }),
  /different document URL/,
)
doc.check()
await doc.step({ op: "page.expectActive" })
assert.equal(await page.evaluate(() => document.body.dataset.time), "1700000000000")
assert.equal(
  await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches),
  true,
)
assert.equal(await page.evaluate(() => innerWidth), 800)
await doc.step({ op: "page.viewport", viewport: { width: 396, height: 576 } })
await doc.step({ op: "page.media", media: { reducedMotion: "no-preference" } })
await doc.step({ op: "page.time", time: 12345 })
assert.equal(
  await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches),
  false,
)
assert.equal(await page.evaluate(() => innerWidth), 396)
assert.equal(await page.evaluate(() => new Date().toISOString()), "1970-01-01T00:00:12.345Z")
for (const url of [item, `${item}/error`, `${item}/refuse`])
  await doc.step({ op: "page.fetch", url })
await assert.rejects(doc.step({ op: "page.fetch", url: `${item}/unknown` }))
assert.equal(
  await page.evaluate(async (url) => (await (await fetch(url)).json()).visible, item),
  true,
)

const worker = context
  .serviceWorkers()
  .find((item) => item.url().startsWith(`chrome-extension://${pkg.id}/`))
assert(worker)
assert.notEqual(await worker.evaluate(() => Date.now()), 12345)
const call = (method = "POST", url: string = route.url) =>
  worker.evaluate(
    async ({ url, method }) => {
      try {
        const response = await fetch(url, { method })
        return [response.status, await response.json()]
      } catch {
        return null
      }
    },
    { url, method },
  )
await network.step({ op: "fixture.service", route: { ...route, json: { state: "ready" } } })
assert.deepEqual(await call(), [200, { state: "ready" }])
{
  const child = page.frames().find((frame) => frame.parentFrame() === page.mainFrame())
  assert(child)
  const read = async (url: string) =>
    fetch(url).then(
      () => "served",
      () => "blocked",
    )
  assert.equal(await child.evaluate(read, item), "blocked")
  const extra = `${origin}/worker`
  await network.step({
    op: "fixture.service",
    route: { method: "GET", url: extra, json: { state: "ready" } },
  })
  assert.equal(await page.evaluate(read, extra), "blocked")
  assert.equal(await child.evaluate(read, extra), "blocked")
  await using popup = await openToolbar(page, pkg.id)
  const check = (frame = "") =>
    popup.evaluate(
      `${frame}fetch(${JSON.stringify(route.url)}, {method:"POST"}).then(async r => (await r.json()).state, () => "blocked")`,
    )
  assert.equal(await check(), "blocked")
  assert.equal(await check("frames[0]."), "blocked")
  await popup.preview({ kind: "preview", width: 320, height: 420 })
  assert.equal(await check(), "blocked")
  assert.equal(await check("frames[0]."), "blocked")
  await popup.endPreview()
}
assert.deepEqual(await call(), [200, { state: "ready" }])
await assert.rejects(
  network.step({
    op: "fixture.service",
    route: { ...route, url: "http://synthetic:only@127.0.0.1:17381/rpc", json: {} },
  }),
  /Undeclared fixture service/,
)
assert.equal(await call("GET"), null)
assert.equal(await call("POST", `${route.url}?more`), null)
await network.step({ op: "fixture.service", route: { ...route, json: null, status: 503 } })
assert.deepEqual(await call(), [503, null])
await network.step({ op: "fixture.service", route: { ...route, unavailable: true } })
assert.equal(await call(), null)
await assert.rejects(
  network.step({
    op: "fixture.service",
    route: { ...route, url: "https://absent.test/", json: {} },
  }),
)

const permission = { name: "notifications", state: "granted" } as const
await assert.rejects(fixturePermissions(page, { ...installation, origins: [] })(permission))
await doc.step({ op: "page.permission", permission })
assert.equal(await page.evaluate(() => Notification.permission), "granted")
const other = context.pages().find((tab) => tab.url() === decoy.url)
assert(other)
assert.notEqual(await other.evaluate(() => Notification.permission), "granted")
await doc.step({ op: "page.permission", permission: { ...permission, state: "denied" } })
assert.equal(await page.evaluate(() => Notification.permission), "denied")
assert.equal(
  await worker.evaluate(() => chrome.permissions.contains({ origins: ["http://127.0.0.1/*"] })),
  true,
)

const stall = { op: "fixture.service", route: { ...route, stall: true } } as const
const pending = { op: "fixture.expectPending", route } as const
await assert.rejects(network.step(pending))
await network.step(stall)
const extension = context
  .pages()
  .find((tab) => tab.url() === `chrome-extension://${pkg.id}/manifest.json`)
assert(extension)
assert.equal(
  await extension.evaluate(
    async ({ url, method }) =>
      fetch(url, { method }).then(
        () => "served",
        () => "blocked",
      ),
    route,
  ),
  "blocked",
)
const held = call()
const observed = await network.step(pending)
assert.deepEqual(observed, { mode: "browser", mechanism: "playwright" })
await network.step({ op: "fixture.service", route: { ...route, json: { ready: true } } })
assert.equal(await held, null)
assert.deepEqual(await call(), [200, { ready: true }])

const explore = `${origin}/explore`
await doc.step({
  op: "page.history",
  kind: "pushState",
  url: explore,
  append: { selector: "main", html: "<a>Explore</a>" },
})
assert.deepEqual(await doc.active().locator("main a").allTextContents(), ["Saved", "Explore"])
await doc.step({ op: "page.history", kind: "replaceState", url: `${explore}?p=1` })
doc.check()
await doc.step({ op: "page.history", kind: "hash", url: `${explore}?p=1#saved` })
doc.check()
await doc.step({ op: "page.history", kind: "back", url: `${explore}?p=1` })
doc.check()
await doc.step({ op: "page.history", kind: "back", url })
doc.check()
await doc.step({ op: "page.expectActive" })
await network.step(stall)
const interrupted = call().then(
  () => "returned",
  () => "retired",
)
await network.step(pending)
await pkg.terminate()
await network.retire()
assert.equal(await interrupted, "retired")
await doc.step({ op: "page.navigate", url: explore, html: "<p>New document</p>" })
await pkg.expectRunning()
const abandoned = assert.rejects(network.step(pending), /Expected a pending worker request/)
await network.close()
await abandoned
const reset = await doc.active().evaluate(() => Date.now())
assert.notEqual(reset, 12345)
assert.notEqual(reset, 1700000000000)
await doc.step({ op: "page.expectActive" })
await other.evaluate(() => {
  document.body.className = "overlay"
})
await assert.rejects(doc.step({ op: "page.expectActive" }), /Unexpected decoy state/)
await page.evaluate(() => history.pushState(null, "", "/unexpected"))
assert.throws(() => doc.check())
console.log(
  `Chromium ${context.browser()?.version()} verified worker-only service routes, toolbar and preview isolation, offline history, permissions and restart during a stalled fetch`,
)
