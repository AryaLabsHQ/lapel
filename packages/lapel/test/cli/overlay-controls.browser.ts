import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { BrowserFailure } from "../../src/cli/failure.ts"
import { overlayControl } from "../../src/cli/overlay-controls.ts"
import { pageControls } from "../../src/testing/controls.ts"

using fixture = mkdtempDisposableSync(join(tmpdir(), "lapel-overlay-"))
await Bun.write(
  join(fixture.path, "manifest.json"),
  JSON.stringify({
    manifest_version: 3,
    version: "1",
    name: "Overlay",
    content_scripts: [{ matches: ["https://fixture.test/*"], js: ["overlay.js"] }],
  }),
)
await Bun.write(
  join(fixture.path, "overlay.js"),
  `
const host = document.createElement("test-overlay")
const root = host.attachShadow({ mode: "closed" })
root.innerHTML = \`<style>
:host{position:fixed;inset:0;pointer-events:none}
section{position:absolute;top:16px;right:16px;width:240px;height:180px;background:white;pointer-events:auto}
header{height:30px}
</style>
<section aria-label="Panel">
<header>Drag</header>
<button>Toggle</button><button>Toggle more</button>
<a href="/post/123">Archive</a>
<details><summary>Details</summary>Private</details>
<p role="status">Ready</p>
</section><slot name="action"></slot>\`
const panel = root.querySelector("section")
const status = root.querySelector("p")
let presses = 0
root.querySelector("button").onclick = e => status.textContent = "Clicked " + ++presses + " " + e.isTrusted
panel.onpointerdown = e => {
  if(e.target.tagName !== "HEADER") return
  panel.setPointerCapture(e.pointerId)
  const x = e.clientX - panel.offsetLeft
  const y = e.clientY - panel.offsetTop
  panel.onpointermove = e => {
    panel.style.left = e.clientX - x + "px"
    panel.style.top = e.clientY - y + "px"
  }
  panel.onpointerup = e => {
    panel.onpointermove = null
    status.textContent = "Dragged " + e.isTrusted
  }
}
document.body.append(host)
`,
)

await using context = await launchBrowser(true)
await context.setOffline(true)
const url = "https://fixture.test/post"
await context.route(/^https?:/, (route) =>
  route.request().url() === url
    ? route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
<button onclick="document.body.dataset.wrong='yes'">Toggle</button>
<other-overlay></other-overlay>
<script>
document.querySelector("other-overlay").attachShadow({mode:"open"}).innerHTML="<button>Toggle</button>"
const original = Node.prototype.getRootNode
Node.prototype.getRootNode = function() {
  const root = original.call(this)
  if (root.mode === "closed") document.body.dataset.leaked = "yes"
  return root
}
</script>`,
      })
    : route.abort(),
)
const browser = context.browser()
assert.ok(browser)
const session = await browser.newBrowserCDPSession()
await session.send("Extensions.loadUnpacked", { path: fixture.path })
await session.detach()
await using page = await context.newPage()
await page.setViewportSize({ width: 640, height: 480 })
await page.goto(url)
const surface = (host?: string) => pageControls((control) => overlayControl(page, control, host))
const overlay = surface("test-overlay")
const panel = overlay.byRole("region", "Panel")
const status = overlay.locator("[role=status]")
const toggle = overlay.button("Toggle")
const failure = (category: string) => (error: unknown) =>
  error instanceof BrowserFailure && error.detail.category === category

await panel.expectBox({
  x: 384,
  y: 16,
  rightInset: 16,
  width: 240,
  height: 180,
  insideViewport: true,
  saveSize: "initial",
})
await surface().button("Toggle").expectVisible()
await surface().byRole("region", "Panel").expectAbsent()
await panel.expectNoOverflow()
await page.evaluate(() => {
  const button = document.createElement("button")
  button.textContent = "Toggle"
  button.slot = "action"
  document.querySelector("test-overlay")?.append(button)
})
await assert.rejects(overlay.button("Toggle", { contains: true }).click(), failure("ambiguous"))
await assert.rejects(overlay.locator("button").click(), failure("ambiguous"))
await assert.rejects(
  surface("other-overlay,test-overlay").button("Toggle").click(),
  failure("ambiguous"),
)
await toggle.click()
await status.expectText("Clicked 1 true")
await toggle.expectFocused()
await overlay.press("Tab")
await overlay.button("more", { contains: true }).expectFocused()
await overlay.press("Tab")
const archive = overlay.byRole("link", "Archive")
await archive.expectFocused()
await archive.expectUrl("https://fixture.test/post/123")
await archive.expectBox({ maxWidth: 120 })
await overlay.press("Tab")
await overlay.byRole("DisclosureTriangle", "Details").expectFocused()
await overlay.press("Enter")
await overlay.locator("details[open]").expectVisible()

function expectPng(png: Uint8Array | undefined, width: number, height: number) {
  assert.ok(png)
  const bytes = Buffer.from(png)
  assert.equal(bytes.readUInt32BE(16), width)
  assert.equal(bytes.readUInt32BE(20), height)
}
expectPng(await panel.screenshot("overlay"), 240, 180)
await page.evaluate(() => history.pushState({}, "", "/next"))
await page.setViewportSize({ width: 320, height: 420 })
await page.evaluate(() => {
  document.body.style.height = "1200px"
  window.scrollTo(0, 80)
})
await panel.expectBox({ x: 64, rightInset: 16, insideViewport: true, sameSizeAs: "initial" })
expectPng(await surface().screenshot("page"), 320, 420)
expectPng(await overlay.screenshot("host"), 320, 420)
expectPng(await panel.expectScreenshot("narrow"), 240, 180)
await surface().expectSize({ width: 320, height: 420 })
assert.equal(await page.evaluate(() => scrollY), 80)
const drag = { fromX: 16, fromY: 16, toX: 50, toY: 130 }
await assert.rejects(panel.drag({ ...drag, fromX: 240 }), failure("mismatch"))
await assert.rejects(panel.drag({ ...drag, toY: 420 }), failure("mismatch"))
await page.evaluate(() => {
  const block = document.createElement("aside")
  block.style.cssText = "position:fixed;inset:0;z-index:1"
  document.body.append(block)
})
await assert.rejects(panel.drag(drag), failure("covered"))
await page.locator("aside").evaluate((element) => element.remove())
await panel.drag(drag)
await status.expectText("Dragged true")
await panel.expectBox({ x: 34, y: 114, sameSizeAs: "initial" })
await assert.rejects(panel.expectBox({ saveSize: "initial" }), failure("mismatch"))
assert.equal(
  await page.evaluate(
    () =>
      document.querySelector("test-overlay")?.shadowRoot === null &&
      !document.body.dataset.leaked &&
      !document.body.dataset.wrong,
  ),
  true,
)

await page.goto(url)
await panel.expectVisible()
await assert.rejects(panel.expectBox({ sameSizeAs: "initial" }), failure("mismatch"))
await panel.expectBox({ saveSize: "initial" })
// Independent reads also cover the failure details without serializing
// four separate assertion timeouts.
await Promise.all([
  assert.rejects(archive.expectUrl("https://fixture.test/post/124"), failure("mismatch")),
  assert.rejects(surface("other-overlay").button("Missing").expectAbsent(), failure("missing")),
  assert.rejects(surface("missing-overlay").button("Missing").expectAbsent(), failure("missing")),
  assert.rejects(panel.expectBox({ maxWidth: 239 }), (error: unknown) => {
    assert.ok(error instanceof BrowserFailure)
    assert.deepEqual(error.detail, {
      category: "mismatch",
      measurement: { kind: "width", expected: 239, actual: 240 },
    })
    return true
  }),
])
