import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromeControl } from "../../src/cli/chrome-controls.ts"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { BrowserFailure } from "../../src/cli/failure.ts"
import { overlayControl } from "../../src/cli/overlay-controls.ts"
import { waitForPaint } from "../../src/cli/overlay-controls-scope.ts"
import { openToolbar } from "../../src/cli/test-chrome.ts"
import { decodeScreenshot } from "../../src/cli/visual-png.ts"
import { pageControls, popupControls } from "../../src/testing/controls.ts"

using fixture = mkdtempDisposableSync(join(tmpdir(), "lapel-overlay-"))
await Bun.write(
  join(fixture.path, "manifest.json"),
  JSON.stringify({
    manifest_version: 3,
    version: "1",
    name: "Overlay",
    action: { default_popup: "popup.html" },
    content_scripts: [{ matches: ["https://fixture.test/*"], js: ["overlay.js"] }],
  }),
)
await Bun.write(
  join(fixture.path, "popup.html"),
  `<!doctype html>
  <button>Duplicate</button><first-control></first-control>
  <text-label>Save text</text-label>
  <rich-label><span><b>Save rich</b></span></rich-label>
  <forward-label>Save forward</forward-label>
  <override-label>Save override</override-label>
  <wrapped-label>Save wrapped</wrapped-label>
  <muted-label>Save muted</muted-label>
  <blocked-label>Save blocked</blocked-label>
  <loading-label>Save loading</loading-label>
  <script src="popup.js"></script>`,
)
await Bun.write(
  join(fixture.path, "popup.js"),
  `
const first = document.querySelector("first-control").attachShadow({mode:"open"})
first.innerHTML = "<button>Open component</button><nested-control></nested-control>"
const nested = first.querySelector("nested-control").attachShadow({mode:"closed"})
nested.innerHTML = "<button>Closed component</button><button>Duplicate</button>"
const forwarded = ["forward","override","wrapped","muted"]
for (const label of ["text","rich",...forwarded,"blocked","loading"]) {
  const host = document.querySelector(label+"-label")
  let inner = host.attachShadow({ mode: label==="text" ? "open" : "closed" })
  if (forwarded.includes(label)) {
    const content = label==="wrapped" ? "<span><slot></slot></span>" : "<slot></slot>"
    inner.innerHTML = "<base-control>"+content+"</base-control>"
    if (label==="override") inner.querySelector("slot").style.pointerEvents="auto"
    if (label==="muted") inner.querySelector("slot").style.pointerEvents="none"
    inner = inner.querySelector("base-control").attachShadow({ mode:"closed" })
  }
  inner.innerHTML = "<button><slot></slot></button>"
  if (label==="override") inner.querySelector("slot").style.pointerEvents="none"
  if (label==="muted") inner.querySelector("slot").style.pointerEvents="auto"
  if (label==="loading" || label==="muted") {
    host.style.display="inline-block"
    inner.querySelector("button").style.pointerEvents="none"
  }
  if (label==="blocked") {
    inner.innerHTML += "<style>:host{position:relative}:host::after{content:'';position:absolute;inset:0}</style>"
  }
  inner.querySelector("button").onclick = e => host.dataset.clicked = String(e.isTrusted)
}
`,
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
.swatch{position:absolute;bottom:0;left:0;width:80px;height:12px;background:rgb(200,10,20);transition:background-color 150ms linear}
</style>
<section aria-label="Panel">
<header><grab-handle></grab-handle></header>
<button>Toggle</button><button>Toggle more</button>
<a href="/post/123">Archive</a>
<details><summary>Details</summary>Private</details>
<p role="status">Ready</p>
<div class="swatch"></div>
</section><slot name="action"></slot>\`
root.querySelector("grab-handle").attachShadow({mode:"closed"}).innerHTML = "<b>Drag</b>"
const panel = root.querySelector("section")
const status = root.querySelector("p")
let presses = 0
root.querySelector("button").onclick = e => {
  status.textContent = "Clicked " + ++presses + " " + e.isTrusted
  root.querySelector(".swatch").style.backgroundColor = presses === 1 ? "rgb(10,200,20)" : "rgb(10,20,200)"
}
panel.onpointerdown = e => {
  if(!e.target.closest("header")) return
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
<other-overlay><button slot="action">Slotted</button></other-overlay>
<input type="range">
<script>
const openRoot = document.querySelector("other-overlay").attachShadow({mode:"open"})
openRoot.innerHTML = '<button>Toggle</button><output></output><slot name="action"></slot>'
openRoot.querySelector("button").onclick = e => openRoot.querySelector("output").textContent = "Open " + e.isTrusted
openRoot.querySelector("button").animate([{opacity:1},{opacity:.9}], {duration:1000,iterations:Infinity})
openRoot.querySelector("button").animate([{color:"red"},{color:"blue"}], 5000).pause()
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
const { id } = await session.send("Extensions.loadUnpacked", { path: fixture.path })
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
const open = surface("other-overlay")
await open.button("Toggle").expectVisible()
await open.button("Slotted").expectAbsent()
await surface().button("Slotted").expectVisible()
await open.byRole("region", "Panel").expectAbsent()
await page.evaluate(() => {
  const button = document.querySelector("other-overlay")?.shadowRoot?.querySelector("button")
  setTimeout(() => button?.focus(), 100)
})
await open.press("Enter")
await open.locator("output").expectText("Open true")
assert.ok(await open.button("Toggle").screenshot("infinite"))
assert.deepEqual(
  await page.evaluate(() =>
    document
      .querySelector("other-overlay")
      ?.shadowRoot?.getAnimations()
      .map((a) => a.playState)
      .sort(),
  ),
  ["paused", "running"],
)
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
const swatch = await overlay.locator(".swatch").screenshot("transition")
assert.ok(swatch)
assert.deepEqual(
  Array.from(decodeScreenshot(Buffer.from(swatch)).buffer.subarray(1, 4)),
  [10, 200, 20],
)
await status.expectText("Clicked 1 true")
await toggle.click()
const entire = await surface().screenshot("transition-page")
assert.ok(entire)
const image = decodeScreenshot(Buffer.from(entire))
// At (390, 190) the only paint is the closed overlay's transitioning swatch.
const pixel = 190 * image.stride + 1 + 390 * image.channels
assert.deepEqual(Array.from(image.buffer.subarray(pixel, pixel + 3)), [10, 20, 200])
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
await page.evaluate(() => {
  const handle = document.createElement("div")
  handle.setAttribute("aria-disabled", "true")
  handle.style.cssText = "position:fixed;left:0;top:0;width:32px;height:32px"
  document.body.append(handle)
})
await assert.rejects(surface().locator("[aria-disabled]").drag(drag), failure("disabled"))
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
  assert.rejects(surface("input").button("Missing").expectAbsent(), failure("missing")),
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

// Popup role queries include controls inside author web components. The same
// role in light DOM and nested shadow DOM is ambiguous, never absent.
await using popup = await openToolbar(page, id)
const toolbar = popupControls((control) => chromeControl(popup, control))
await waitForPaint(popup)
await toolbar.button("Open component").expectVisible()
await toolbar.button("Closed component").expectVisible()
await toolbar.button("Closed component").click()
await toolbar.button("Closed component").expectFocused()
await assert.rejects(toolbar.button("Save blocked").click(), failure("covered"))
await assert.rejects(toolbar.button("Save loading").click(), failure("covered"))
await assert.rejects(toolbar.button("Save muted").click(), failure("covered"))
for (const label of ["text", "rich", "forward", "override", "wrapped"]) {
  await toolbar.button(`Save ${label}`).click()
  await toolbar.locator(`${label}-label`).expectAttribute("data-clicked", "true")
}
await assert.rejects(toolbar.button("Duplicate").expectAbsent(), failure("ambiguous"))
await assert.rejects(toolbar.button("Closed component").expectAbsent(), failure("mismatch"))
