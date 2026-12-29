import assert from "node:assert/strict"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CDPSession } from "playwright"
import { chromeControl } from "../../src/cli/chrome-controls.ts"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { BrowserFailure } from "../../src/cli/failure.ts"
import { openToolbar, ToolbarClosed } from "../../src/cli/test-chrome.ts"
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
/* Logging pointerdown must not move the target before pointerup. */
output{display:block;height:20px;white-space:nowrap}
button{width:96px;height:40px;forced-color-adjust:none;background:rgb(20,100,150);font-family:monospace;--accent:rgb(12, 30, 220)}
</style><main><button>Toggle</button><input aria-label="Code"><input type="checkbox" aria-label="Confirm">
<output role="status"></output><div><button disabled>Duplicate</button><button>Duplicate</button></div>
<button id="moving">Moving</button><span id="wrap">First<br>Second</span>
<details><summary>Details</summary>Private</details>
<button role="switch" aria-checked="true">Enabled</button><button role="tab" aria-selected="true">Status</button>
<button id="sync">Resume</button>
<button id="lift">Lift</button><input aria-label="Save draft"><input type="button" value="Save and close">
<footer>Scroll</footer></main><script src="popup.js"></script>`,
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
document.querySelector("#lift").addEventListener("pointerover", event=>{
  event.target.style.transform = "translateY(-1px)"
})
document.addEventListener("keydown",event=>{
  if (event.key==="." || event.key==="!") {
    event.target.setAttribute("data-"+event.code, [event.keyCode,event.shiftKey].join("-"))
  }
})
function save(name) {
  chrome.storage.local.set({ [name]: true })
  window.close()
}
document.querySelector('[aria-label="Save draft"]').addEventListener("keydown",event=>{
  if(event.key==="Enter") save("entered")
})
document.addEventListener("keydown",event=>{
  if(event.key==="Escape") {
    event.preventDefault()
    save("escaped")
  }
})
document.querySelector('[type="button"]').addEventListener("click",event=>save(event.detail ? "clicked" : "spaced"))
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
await run({ kind: "click", locator: { role: "button", name: "Lift" } })
await event("click")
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
const printable = `${Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join("")}é東京🪶`
await run({ kind: "type", locator: field, text: printable })
await run({ kind: "expectValue", locator: field, value: printable })
await run({ kind: "expectAttribute", locator: field, attribute: "data-period", value: "190-false" })
await run({ kind: "expectAttribute", locator: field, attribute: "data-digit1", value: "49-true" })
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
// Only a confirmed closed popup can excuse losing keyUp. A late error must
// propagate without delivering another activation.
for (const error of [new Error("Timed out"), new Error("Protocol failure")]) {
  let activations = 0
  const send: CDPSession["send"] = async (method, params) => {
    if (method === "Input.dispatchKeyEvent" && params && "type" in params) {
      if (params.type === "keyUp") {
        await popup.send(method, params)
        throw error
      }
      if (params.type === "keyDown") activations++
    }
    return popup.send(method, params)
  }
  await assert.rejects(
    chromeControl({ send }, { kind: "press", locator: button, key: "Enter" }),
    (cause) => cause === error,
  )
  assert.equal(activations, 1)
}
// Exercise the race deterministically. Let the native bubble detach after
// the accepted Enter and before the key release reaches Chrome.
const monitor = await browser.newBrowserCDPSession()
const waitClosed = async () => {
  const deadline = performance.now() + 2000
  while (
    (await monitor.send("Target.getTargets")).targetInfos.some(
      (t) => t.url === `chrome-extension://${id}/popup.html`,
    )
  ) {
    if (performance.now() >= deadline) throw new Error("Toolbar did not close")
    await Bun.sleep(10)
  }
}
const send: CDPSession["send"] = async (method, params) => {
  if (method === "Input.dispatchKeyEvent" && params && "type" in params && params.type === "keyUp")
    await waitClosed()
  return popup.send(method, params)
}
await chromeControl(
  { send },
  { kind: "press", locator: { role: "textbox", name: "Save draft" }, key: "Enter" },
)
await waitClosed()
await using again = await openToolbar(page, id)
// Model the other possible ordering. Deliver the real click once, then
// surface detachment instead of the acknowledgement after closure.
const release: CDPSession["send"] = async (method, params) => {
  const result = await again.send(method, params)
  if (
    method === "Input.dispatchMouseEvent" &&
    params &&
    "type" in params &&
    params.type === "mouseReleased"
  ) {
    await waitClosed()
    throw new ToolbarClosed(true)
  }
  return result
}
await chromeControl(
  { send: release },
  { kind: "click", locator: { role: "button", name: "Save and close" } },
)
await waitClosed()
for (const key of ["Escape", "Space"] as const) {
  await using current = await openToolbar(page, id)
  let downs = 0
  const send: CDPSession["send"] = async (method, params) => {
    if (method === "Input.dispatchKeyEvent" && params && "type" in params) {
      if (params.type === "keyUp") {
        // Escape closes on keyDown. Space activates the button on keyUp.
        if (key === "Space") await current.send(method, params)
        await waitClosed()
        throw new ToolbarClosed(key === "Space")
      }
      downs++
    }
    return current.send(method, params)
  }
  await chromeControl(
    { send },
    { kind: "press", locator: { role: "button", name: "Save and close" }, key },
  )
  assert.equal(downs, 1)
}
// Escape can close the bubble before Chrome acknowledges the keyDown that did it.
{
  await using current = await openToolbar(page, id)
  let events = 0
  const send: CDPSession["send"] = async (method, params) => {
    if (method !== "Input.dispatchKeyEvent") return current.send(method, params)
    events++
    await current.send(method, params).catch((error: unknown) => {
      if (!(error instanceof ToolbarClosed)) throw error
    })
    await waitClosed()
    throw new ToolbarClosed(true)
  }
  await chromeControl({ send }, { kind: "press", key: "Escape" })
  assert.equal(events, 1)
}
await monitor.detach()
await using storage = await context.newPage()
await storage.goto(`chrome-extension://${id}/manifest.json`)
assert.deepEqual(await storage.evaluate(() => chrome.storage.local.get(null)), {
  entered: true,
  clicked: true,
  escaped: true,
  spaced: true,
  enabled: true,
})
await using premature = await openToolbar(page, id)
// Losing a target before Chrome accepts a release cannot count as a click
// or a Space activation.
const beforeRelease: CDPSession["send"] = async (method, params) => {
  if (
    params &&
    "type" in params &&
    ((method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") ||
      (method === "Input.dispatchKeyEvent" && params.type === "keyUp"))
  )
    throw new ToolbarClosed(false)
  return premature.send(method, params)
}
await assert.rejects(
  chromeControl({ send: beforeRelease }, { kind: "click", locator: button }),
  ToolbarClosed,
)
await assert.rejects(
  chromeControl({ send: beforeRelease }, { kind: "press", key: "Space", locator: button }),
  ToolbarClosed,
)
// A keyDown that never reached Chrome closed nothing, and a lost Space was never released.
for (const [key, dispatched] of [
  ["Escape", false],
  ["Space", true],
] as const) {
  const send: CDPSession["send"] = async (method, params) => {
    if (method === "Input.dispatchKeyEvent") throw new ToolbarClosed(dispatched)
    return premature.send(method, params)
  }
  await assert.rejects(chromeControl({ send }, { kind: "press", key }), ToolbarClosed)
}
console.log("Chrome toolbar input and previews passed")
