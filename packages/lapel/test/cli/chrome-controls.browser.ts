import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromeControl } from "../../src/cli/chrome-controls.ts"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { BrowserFailure } from "../../src/cli/failure.ts"
import { openToolbar } from "../../src/cli/test-chrome.ts"
import { decodeScreenshot } from "../../src/cli/visual-png.ts"
import type { Control } from "../../src/testing/controls.ts"

using extension = mkdtempDisposableSync(join(tmpdir(), "lapel-controls-"))
await Bun.write(
  join(extension.path, "manifest.json"),
  JSON.stringify({
    name: "Controls",
    version: "1",
    manifest_version: 3,
    permissions: ["storage"],
    action: { default_popup: "popup.html" },
  }),
)
await Bun.write(
  join(extension.path, "popup.html"),
  `<!doctype html><style>
body{margin:0;width:392px;height:560px}
@media(min-width:160px) and (min-height:160px){body{max-width:100vw;max-height:100vh}}
main{height:100%;overflow-y:auto;scrollbar-width:thin}main>footer{height:900px}
button{width:96px;height:40px;forced-color-adjust:none;background:rgb(20,100,150);font-family:monospace;--accent:rgb(12, 30, 220)}
</style><main><button>Toggle</button><input aria-label="Code"><input type="checkbox" aria-label="Confirm">
<output role="status"></output><div><button disabled>Duplicate</button><button>Duplicate</button></div>
<button id="moving">Moving</button><span id="wrap">First<br>Second</span>
<details><summary>Details</summary>Private</details>
<button role="switch" aria-checked="true">Enabled</button><button role="tab" aria-selected="true">Status</button>
<button id="sync">Resume</button><footer>Scroll</footer></main><script src="popup.js"></script>`,
)
await Bun.write(
  join(extension.path, "popup.js"),
  `
const sync = document.querySelector("#sync")
sync.addEventListener("click", () => chrome.storage.local.set({enabled: true}))
const poll = setInterval(async () => {
  if (document.visibilityState !== "visible" || !(await chrome.storage.local.get("enabled")).enabled) return
  sync.textContent = "Pause"
  clearInterval(poll)
}, 100)
document.querySelector("#moving").addEventListener("pointerover", event => {
  event.target.style.transform="translateX(80px)"
})
for (const type of ["click","keydown","keyup","pointerdown","pointerup","pointerover","input"]) {
  document.addEventListener(type, event => {
    document.querySelector("output").textContent = type + " " + event.isTrusted
  })
}
`,
)
await using context = await launchBrowser(true)
await context.route(/^https?:/, (route) => route.abort())
const browser = context.browser()
assert(browser)
const session = await browser.newBrowserCDPSession()
const { id } = await session.send("Extensions.loadUnpacked", { path: extension.path })
await session.detach()
await using page = await context.newPage()
await page.setViewportSize({ width: 320, height: 420 })
await page.goto("data:text/html,fixture")
await using popup = await openToolbar(page, id)
assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [320, 420])
await assert.rejects(
  chromeControl(popup, {
    kind: "expectVisible",
    locator: { role: "button", name: "Missing" },
    timeoutMs: 10,
  }),
  (error) => error instanceof BrowserFailure && error.detail.category === "missing",
)

const run = (control: Control) => chromeControl(popup, control)
const button = { role: "button", name: "Toggle" }
const field = { role: "textbox", name: "Code" }
const checkbox = { role: "checkbox", name: "Confirm" }
const event = (name: string) =>
  run({ kind: "expectText", locator: { selector: "output" }, text: `${name} true` })
const capture = async (width: number, height: number, locator?: typeof button) => {
  const bytes = await run({ kind: "screenshot", name: "panel", ...(locator ? { locator } : {}) })
  assert(bytes)
  const png = decodeScreenshot(Buffer.from(bytes))
  assert.deepEqual([png.width, png.height], [width, height])
  assert(
    png.buffer.includes(Buffer.from([20, 100, 150])),
    "The captured image must contain the button face",
  )
}
await run({ kind: "expectSize", width: 392, height: 560 })
await run({ kind: "expectNoOverflow" })
await run({ kind: "expectAbsent", locator: { role: "button", name: "Tog" } })
await run({ kind: "expectVisible", locator: { role: "button", name: "Tog", contains: true } })
await run({ kind: "expectDisabled", locator: { selector: "button:disabled" }, value: true })
await run({ kind: "expectChecked", locator: { role: "switch", name: "Enabled" }, value: true })
await run({ kind: "expectSelected", locator: { role: "tab", name: "Status" }, value: true })
await run({ kind: "expectAttribute", locator: field, attribute: "aria-label", value: "Code" })
await run({ kind: "expectFont", locator: button, family: "monospace" })
await run({ kind: "expectMaxPadding", locator: button, pixels: 96 })
await run({
  kind: "expectColor",
  locator: button,
  property: "--accent",
  greater: "blue",
  less: "red",
})
await run({ kind: "expectAbove", locator: button, other: { selector: "details" } })
await run({
  kind: "expectNoText",
  locator: { selector: "details" },
  text: "private",
  ignoreCase: true,
})
await assert.rejects(
  run({ kind: "click", locator: { role: "button", name: "Duplicate" } }),
  (error) =>
    error instanceof BrowserFailure &&
    error.detail.category === "ambiguous" &&
    !error.message.includes("Duplicate"),
)
await assert.rejects(
  run({ kind: "click", locator: { selector: "#moving" } }),
  (error) => error instanceof BrowserFailure && error.detail.category === "covered",
)
await run({ kind: "expectMinTarget", locator: button, width: 24, height: 24 })
await run({ kind: "expectSingleLine", locator: button })
await run({ kind: "expectNoTransition", locator: button, property: "color" })
await run({ kind: "hover", locator: button })
await event("pointerover")
await run({ kind: "pointerDown", locator: button })
await event("pointerdown")
await run({ kind: "pointerUp", locator: button })
await event("click")
await run({ kind: "click", locator: checkbox })
await run({ kind: "expectChecked", locator: checkbox, value: true })
await run({ kind: "press", key: "Space", locator: checkbox })
await run({ kind: "expectChecked", locator: checkbox, value: false })
await run({ kind: "fill", locator: field, text: "replace" })
await run({ kind: "fill", locator: field, text: "new" })
await run({ kind: "expectValue", locator: field, value: "new" })
await event("input")
await run({ kind: "fill", locator: field, text: "" })
await run({ kind: "type", locator: field, text: "test-1234" })
await run({ kind: "expectValue", locator: field, value: "test-1234" })
await run({ kind: "press", key: "ArrowLeft" })
await event("keyup")
await run({ kind: "expectCaret", locator: field, index: 8 })
await capture(392, 560)
await capture(96, 40, button)
await run({
  kind: "preview",
  width: 180,
  height: 140,
  zoom: 2,
  reducedMotion: true,
  forcedColors: true,
})
await run({ kind: "expectSize", width: 180, height: 140 })
await run({ kind: "press", locator: button, key: "Enter" })
await event("keyup")
await run({ kind: "expectNoLoopingAnimations" })
await capture(360, 280)
await capture(192, 80, button)
await run({ kind: "expectSize", width: 180, height: 140 })
await assert.rejects(
  run({ kind: "preview", width: 320, height: 240 }),
  /End the active preview first/,
)
await run({ kind: "endPreview" })
await run({ kind: "preview", width: 320, height: 240 })
await run({ kind: "expectValue", locator: field, value: "" })
await capture(320, 240)
// This second document changes shared storage without touching the toolbar's
// focused draft. The original must remain visible for its own poll to run.
const pause = { role: "button", name: "Pause" }
await run({ kind: "press", locator: { role: "button", name: "Resume" }, key: "Enter" })
await run({ kind: "expectVisible", locator: pause })
await run({ kind: "endPreview" })
await run({ kind: "expectVisible", locator: pause, timeoutMs: 5000 })
await run({ kind: "expectSize", width: 392, height: 560 })
await run({ kind: "expectFocused", locator: field, value: true })
await run({ kind: "expectCaret", locator: field, index: 8 })
await capture(392, 560)
await assert.rejects(run({ kind: "expectSingleLine", locator: { selector: "#wrap" } }), (error) => {
  assert(error instanceof BrowserFailure)
  assert.deepEqual(error.detail, {
    category: "mismatch",
    measurement: { kind: "lines", actual: 2, expected: 1 },
  })
  return true
})
console.log("Chrome toolbar input and previews passed")
