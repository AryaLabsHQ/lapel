import assert from "node:assert/strict"
import {
  chooseMenu,
  expectClipboard,
  keys,
  launchExtension,
  openToolbarPopup,
  popupLoaded,
  waitFor,
} from "./runtime-chrome.ts"

await using context = await launchExtension("packages/lapel/test/runtime-browser/dist")
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
const origin = "https://fixture.test"
await context.grantPermissions(["clipboard-read"], { origin })
await context.route(`${origin}/**`, (route) => {
  const path = new URL(route.request().url()).pathname
  return route.fulfill({
    contentType: "text/html",
    body:
      path === "/child"
        ? "<title>Frame</title><p>Selected words</p>"
        : `<title>${path}</title><p>Parent text</p><iframe src="/child"></iframe>`,
  })
})
const page = await context.newPage()
await page.goto(`${origin}/article`)
const tabId = await worker.evaluate(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  await chrome.storage.local.set({ count: { version: 1, value: 7 } })
  return tab?.id
})
assert.ok(tabId)

// Only the toolbar interaction grants activeTab. The popup reads via the content action.
await openToolbarPopup()
await popupLoaded(context, "Runtime")
await waitFor("popup migration", () =>
  worker.evaluate(
    async () =>
      (await chrome.storage.local.get<{ count: { version: number } }>("count")).count.version === 2,
  ),
)
assert.deepEqual(
  await worker.evaluate(async () => (await chrome.storage.local.get("count")).count),
  { version: 2, value: "8" },
)
await keys("Escape")
await expectClipboard(page, "Popup 7 /article:")
console.log("Toolbar popup read the active document, copied it and migrated storage")

await chooseMenu(page.frameLocator("iframe").locator("p"), "selection")
await expectClipboard(page, "Frame:Selected words")
await chooseMenu(page.locator("p"), "page")
await expectClipboard(page, "/article:")
console.log("Native menus reached the selected iframe and the parent document")

// Hold exactly one real delivery after injection, without replacing its arguments or result.
await worker.evaluate(() => {
  const send = chrome.tabs.sendMessage
  chrome.tabs.sendMessage = new Proxy(send, {
    async apply(target, receiver, args) {
      chrome.tabs.sendMessage = send
      const resume = Promise.withResolvers<void>()
      chrome.storage.onChanged.addListener((changes) => {
        if (changes.resume) resume.resolve()
      })
      await chrome.storage.local.set({ waiting: true })
      await resume.promise
      return Reflect.apply(target, receiver, args)
    },
  })
})
await chooseMenu(page.locator("p"), "page")
await waitFor("delivery barrier", () =>
  worker.evaluate(async () => (await chrome.storage.local.get("waiting")).waiting === true),
)
await page.goto(`${origin}/replacement`)
await worker.evaluate(async (tabId) => {
  // Install a real receiver so an incorrect tab-wide send could succeed.
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content/Page.js"] })
  await chrome.storage.local.set({ resume: true })
}, tabId)
await waitFor("failed delivery badge", () =>
  worker.evaluate(async (tabId) => (await chrome.action.getBadgeText({ tabId })) === "!", tabId),
)
await expectClipboard(page, "/article:")
console.log("Navigation failed the pending delivery and left the clipboard unchanged")
