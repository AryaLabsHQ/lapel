import assert from "node:assert/strict"
import { resolve } from "node:path"
import { type CDPSession, chromium, type Page } from "playwright"

assert.equal(
  process.env.LAPEL_XVFB,
  "1",
  "Use bun run test:browser to run inside an isolated Xvfb display",
)

// Listen before sending CDP commands so even a fast shutdown is observable.
function waitForWorker(session: CDPSession, url: string, status: "running" | "stopped") {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${url} never reached ${status}`)), 5000)
    session.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
      const version = versions.find((v) => v.scriptURL === url && v.runningStatus === status)
      if (version) {
        clearTimeout(timer)
        resolve(version.versionId)
      }
    })
  })
}

function marks(page: Page) {
  return page.evaluate(() => ({ ...document.documentElement.dataset }))
}

const dir = resolve("examples/shortcut/dist")
await using context = await chromium.launchPersistentContext("", {
  headless: false,
  args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
})
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
assert.match(worker.url(), /^chrome-extension:\/\/[a-p]{32}\/worker\.js$/)
const installed = await worker.evaluate(async () => ({
  commands: await chrome.commands.getAll(),
  granted: (await chrome.permissions.getAll()).origins,
  manifest: chrome.runtime.getManifest(),
}))
assert.deepEqual(installed.manifest.permissions, ["activeTab", "scripting"])
assert.deepEqual(installed.granted ?? [], [])
assert.deepEqual(installed.manifest.host_permissions ?? [], [])
assert.deepEqual(installed.manifest.optional_host_permissions ?? [], [])
assert.equal(installed.commands.find((c) => c.name === "mark-page")?.shortcut, "Ctrl+Shift+Y")
console.log(
  `Chromium ${context.browser()?.version()} registered mark-page without host permissions`,
)

await context.route("https://fixture.test/**", (route) =>
  route.fulfill({
    contentType: "text/html",
    body: `<title>${new URL(route.request().url()).pathname}</title>`,
  }),
)
const decoy = await context.newPage()
await decoy.goto("https://fixture.test/inactive")
const active = await context.newPage()
await active.goto("https://fixture.test/active")
await active.bringToFront()
assert.deepEqual(await marks(active), {})

const session = await context.newCDPSession(active)
const started = waitForWorker(session, worker.url(), "running")
await session.send("ServiceWorker.enable")
const versionId = await started
const stopped = waitForWorker(session, worker.url(), "stopped")
await session.send("ServiceWorker.stopWorker", { versionId })
assert.equal(await stopped, versionId)

for (const count of ["1", "2"]) {
  const title = `Active page ${count}`
  await active.evaluate((value) => {
    document.title = value
  }, title)
  const restarted = count === "1" && waitForWorker(session, worker.url(), "running")
  // Playwright's keyboard.press bypasses Chrome's extension accelerators.
  await Bun.$`xdotool key ctrl+shift+y`
  if (restarted) assert.equal(await restarted, versionId)
  await active.waitForFunction(
    (expected) => document.documentElement.dataset.lapelTitle === expected,
    title,
    { timeout: 5000 },
  )
  // Give any duplicate listener from this same keypress time to finish.
  await Bun.sleep(200)
  assert.deepEqual(await marks(active), { lapelCount: count, lapelTitle: title })
  assert.deepEqual(await marks(decoy), {})
  console.log(`Ctrl+Shift+Y (${count === "1" ? "cold" : "warm"}) → ${title}, count ${count}`)
}

// Both actions run for a shortcut, but only the command target should accept messages.
const live = context.serviceWorkers()[0]
assert.ok(live)
const replies = await live.evaluate(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (tab?.id === undefined) throw new Error("No active fixture tab")
  const id = tab.id
  const send = (action: string) =>
    chrome.tabs.sendMessage(id, { _tag: "lapel/Action", action, payload: null }, { frameId: 0 })
  const local = await send("Page/ReadTitle")
  const command = await send("Page/Mark")
  return { local, command }
})
assert.equal(replies.local, undefined)
assert.deepEqual(replies.command, { _tag: "Success", value: null })
assert.deepEqual(await marks(active), { lapelCount: "3", lapelTitle: "Active page 2" })
console.log("The command target accepted a message while ReadTitle stayed local")
