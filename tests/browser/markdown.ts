import assert from "node:assert/strict"
import { mkdtempDisposable } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { popup } from "./markdown-popup.ts"
import { chooseMenu, expectClipboard, keys, launchExtension, waitFor } from "./runtime-chrome.ts"

const origin = "https://fixture.test"
const url = `${origin}/notes`
const fixture = `<!doctype html><title>Field notes</title>
<h2>Morning</h2>
<p>Bring <strong>water</strong> today.</p>
<a href="/guide"><span id="guide">Read more</span></a>
<footer>Do not include
  <a href="/map" style="display:inline-flex;padding:12px"><img width="8" height="8" alt="Map" src="/pin.svg"></a>
  <a href="/tiny" style="display:inline-flex"><img width="8" height="8" alt="Tiny" src="/pin.svg"></a>
  <pre><code class="language-ts">function count() {
<span id="first">  const </span><a href="/docs"><span id="symbol">value</span></a> = 3;
<span id="last">  return value;</span>
}</code></pre>
  <ol start="5"><li>Gather</li><li>Before <span id="measure">Measure</span></li><li id="mix">Mix well</li><li>Finish</li></ol>
</footer>`
await using downloads = await mkdtempDisposable(join(tmpdir(), "markdown-it-"))
await using context = await launchExtension("examples/markdown-it/dist")
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
await context.grantPermissions(["clipboard-read"], { origin })
await context.route(`${origin}/**`, (r) =>
  r.fulfill({
    contentType: "text/html",
    body: r.request().url() === url ? fixture : "<title>Empty</title>",
  }),
)
const page = await context.newPage()
await page.route(`${origin}/pin.svg`, (route) =>
  route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="4"/></svg>',
  }),
)
await page.goto(url)
const cdp = await context.newCDPSession(page)
const heading = page.locator("h2")
const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
async function checkPage(section: string) {
  await waitFor("new page clip", async () => (await clipboard()).includes(`## ${section}`))
  const clip = await clipboard()
  assert.equal(
    clip.replace(/^> Clipped: .+$/m, "> Clipped: TIME"),
    `# Field notes\n\n> Source: ${url}\n\n> Clipped: TIME\n\n---\n\n## ${section}\n\nBring **water** today.\n\n[Read more](/guide)`,
  )
  return clip
}

const initial = await popup(cdp, worker, true)
assert.equal(await initial.text("kbd"), "Ctrl+Shift+Y")
assert.equal(await initial.text(".empty:not([hidden]) h2"), "Nothing clipped yet")
await initial.activate("convert")
await initial.status("success")
await initial.expectFocus("#convert button")
for (const selector of [
  "#pick button",
  'pre[role=region][aria-label="Markdown preview"]',
  "#recopy button",
  "#download button",
]) {
  await keys("Tab")
  await initial.expectFocus(selector)
}
const preview = await initial.text("pre")
await initial.close()
assert.equal(await checkPage("Morning"), preview)
console.log(
  "Real toolbar popup granted access, converted the active page and showed the copied Markdown",
)

// A toolbar bubble vanishes on tab change. Load its packaged entry in an inactive
// extension tab so the opening tab and the tab active at click can differ.
const [panelTab] = await Promise.all([
  context.waitForEvent("page"),
  worker.evaluate(() => chrome.tabs.create({ url: "popup.html", active: false })),
])
await panelTab.locator("pre").waitFor()
assert.equal(await panelTab.locator("pre").textContent(), preview)
const paper = () =>
  panelTab.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)
await panelTab.emulateMedia({ colorScheme: "light" })
const light = await paper()
await panelTab.emulateMedia({ colorScheme: "dark" })
assert.notEqual(await paper(), light)
await panelTab.bringToFront()
await Promise.all([
  panelTab.waitForEvent("close"),
  panelTab.getByRole("button", { name: "Pick element" }).click(),
])
const picker = page.locator('[data-markdown-it="picker"]')
await picker.waitFor({ state: "attached" })
await page.bringToFront()
await page.keyboard.press("Escape")
await picker.waitFor({ state: "detached" })
console.log("Themed popup retained keyboard focus and targeted the tab active at mount")

const malformed = {
  version: 1,
  value: { kind: "page", markdown: "   ", title: "Field notes", url, capturedAt: Date.now() },
}
await heading.evaluate((el) => {
  el.textContent = "Recovered"
})
await worker.evaluate((lastClip) => chrome.storage.local.set({ lastClip }), malformed)
const broken = await popup(cdp, worker, false, "warning")
assert.equal(
  await broken.status("warning"),
  "Couldn’t load the last clip. Copy a new one to replace it.",
)
assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get("lastClip")), {
  lastClip: malformed,
})
const recoveryWrites = await broken.countClipboardWrites()
await broken.activate("convert")
await broken.status("success")
assert.equal(await recoveryWrites(), 1)
const recovered = await broken.text("pre")
await broken.close()
const reopened = await popup(cdp, worker)
assert.equal(await reopened.text("pre"), recovered)
await reopened.close()
assert.equal(await checkPage("Recovered"), recovered)
console.log("A malformed clip survived opening and recovered with one explicit copy")

async function copyRange(selector: string, end: number, expected: string, through = selector) {
  const start = page.locator(selector)
  await start.evaluate(
    (el, { through, end }) => {
      const first = el.firstChild
      const last = document.querySelector(through)?.firstChild
      if (!(first instanceof Text && last instanceof Text)) throw new Error("Missing text boundary")
      getSelection()?.setBaseAndExtent(first, 0, last, end)
    },
    { through, end },
  )
  // The shared menu helper would replace this range with the entire element.
  await start.click({ button: "right", position: { x: 10, y: 8 } })
  await Bun.sleep(150)
  await keys("End", "Up", "Return")
  await expectClipboard(page, expected)
}

const notice = page.locator('[data-markdown-it="notice"]')
async function expectNotice(role: "status" | "alert", message: string) {
  await notice.waitFor({ state: "attached" })
  // Read the public accessibility tree, leaving the extension's closed shadow root intact.
  const { nodes } = await cdp.send("Accessibility.getFullAXTree")
  assert.ok(nodes.some((node) => node.role?.value === role))
  assert.ok(nodes.some((node) => node.role?.value === "StaticText" && node.name?.value === message))
}

await heading.evaluate((el) => {
  el.textContent = "Midday"
})
assert.equal(await notice.count(), 0)
await keys("ctrl+shift+y")
await checkPage("Midday")
await expectNotice("status", "Copied as Markdown.")
await notice.waitFor({ state: "detached" })
await heading.evaluate((el) => {
  el.textContent = "Evening"
})
await chooseMenu(heading, "page")
await checkPage("Evening")
await copyRange("strong", 5, "**water**")
await copyRange("#guide", 4, "[Read](/guide)")
const lines = "  const value = 3;\n  return value;"
const fenced = (code: string) => ["```ts", code, "```"].join("\n")
await copyRange("#first", 15, fenced(lines), "#last")
await copyRange("#measure", 3, "6.  Measure\n7.  Mix", "#mix")
console.log("Selections preserved indented code, its language and partial ordered-list numbering")
await chooseMenu(page.locator("p"), "selection")
const selection = "Bring **water** today."
await expectClipboard(page, selection)
console.log("Shortcut and native menus preserved page, bold text and partial link Markdown")

await heading.selectText()
await keys("ctrl+c")
await expectClipboard(page, "Evening")
const saved = await popup(cdp, worker)
assert.equal(await saved.text(".clip h2"), "Selection from: Field notes")
assert.equal(await saved.text(".source bdi"), "fixture.test")
assert.equal(await saved.text(".counts"), "3 words · 22 chars · ≈6 tokens")
assert.equal(await saved.text("pre"), selection)
await saved.activate("recopy")
await saved.status("success")
await saved.expectPagehideCleanup()
await saved.close()
await expectClipboard(page, selection)
console.log("Recopy restored the saved selection and pagehide disposed the mounted popup")

async function pick() {
  const panel = await popup(cdp, worker)
  await panel.activate("pick")
  await picker.waitFor({ state: "attached" })
  await page.waitForFunction(() => document.hasFocus())
}
await pick()
// A page must not be able to choose an element on the user's behalf.
await heading.evaluate((el) => {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  for (const key of ["ArrowDown", "Enter"]) {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
  }
})
assert.equal(await picker.count(), 1)
await page.keyboard.press("Escape")
await picker.waitFor({ state: "detached" })
await expectClipboard(page, selection)
await pick()
await page.locator("#guide").click()
await picker.waitFor({ state: "detached" })
assert.equal(page.url(), url)
await expectClipboard(page, "[Read more](/guide)")
await pick()
const tabs = context.pages().length
const tiny = page.locator('a[href="/tiny"] img')
await tiny.click()
assert.equal(page.url(), url)
await tiny.click({ button: "middle" })
assert.equal(await picker.count(), 1)
assert.equal(context.pages().length, tabs)
assert.equal(page.url(), url)
await page.locator('a[href="/map"] img').click()
await picker.waitFor({ state: "detached" })
assert.equal(page.url(), url)
assert.equal(context.pages().length, tabs)
await expectClipboard(page, "[![Map](/pin.svg)](/map)")
await pick()
await page.locator("#symbol").click()
await picker.waitFor({ state: "detached" })
assert.equal(page.url(), url)
await expectClipboard(page, fenced(`function count() {\n${lines}\n}`))
console.log("Picking a linked syntax token copied the full fenced block without navigating")
await pick()
const original = await picker.evaluateHandle((el) => el)
await pick()
assert.equal(await original.evaluate((el) => el.isConnected), false)
await original.dispose()
assert.equal(await picker.count(), 1)
await page.keyboard.press("ArrowDown")
await page.keyboard.press("Enter")
await picker.waitFor({ state: "detached" })
const element = "## Evening"
await expectClipboard(page, element)
console.log(
  "Picker canceled, preserved nested links, blocked tiny anchors and captured a heading by keyboard",
)

// Leave room for the saved element but not a new page clip.
await worker.evaluate(async () => {
  const local = chrome.storage.local
  const bytes = local.QUOTA_BYTES - (await local.getBytesInUse(null)) - 16
  await local.set({ fill: "x".repeat(bytes) })
})
const full = await popup(cdp, worker)
const writes = await full.countClipboardWrites()
await full.activate("convert")
assert.equal(await full.status("warning"), "Copied, but couldn’t save the preview.")
assert.equal(await writes(), 1)
const unsavedPreview = await full.text("pre")
await full.close()
const unsaved = await checkPage("Evening")
assert.equal(unsavedPreview, unsaved)
await worker.evaluate(() => chrome.storage.local.remove("fill"))
console.log("Storage quota failed visibly after exactly one successful copy")

await page.goto(`${origin}/empty`)
assert.equal(await notice.count(), 0)
await keys("ctrl+shift+y")
await expectNotice("alert", "No readable content here.")
// Unlike the two-second success message, an urgent error waits for user input.
await page.evaluate(() => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
})
await Bun.sleep(2300)
assert.equal(await notice.count(), 1)
await page.keyboard.press("Escape")
await notice.waitFor({ state: "detached" })
await expectClipboard(page, unsaved)
console.log("Success expired and the empty-page alert waited for dismissal without copying")

for (const [target, reason] of [
  [`${origin}/empty`, "No readable content here."],
  ["chrome://version/", "Can’t reach this tab. Open a regular web page and try again."],
] as const) {
  await page.goto(target)
  const panel = await popup(cdp, worker)
  await panel.activate("convert")
  assert.equal(await panel.status("error"), reason)
  assert.equal(await panel.text("pre"), element)
  await panel.close()
}
await page.goto(url)
await expectClipboard(page, unsaved)
console.log("Empty and restricted documents failed visibly and preserved the clip")

const browser = context.browser()
assert.ok(browser)
const downloadSession = await browser.newBrowserCDPSession()
await downloadSession.send("Browser.setDownloadBehavior", {
  behavior: "allow",
  downloadPath: downloads.path,
  eventsEnabled: true,
})
let file: string | undefined
downloadSession.on("Browser.downloadProgress", (event) => {
  if (event.state === "completed") file = event.filePath
})
const panel = await popup(cdp, worker)
await panel.activate("download")
await waitFor("Markdown download", async () => !!file)
assert.equal(file, join(downloads.path, "Element from- Field notes.md"))
assert.equal(await Bun.file(file).text(), element)
console.log("Download preserved the latest clip and sanitized its filename")

await page.bringToFront()
const settings = await popup(cdp, worker)
const [shortcuts] = await Promise.all([
  context.waitForEvent("page"),
  settings.activate("shortcuts"),
])
await shortcuts.waitForURL("chrome://extensions/shortcuts")
console.log("Configure shortcut opened Chrome's shortcut editor")
