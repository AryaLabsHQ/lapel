import assert from "node:assert/strict"
import { mkdtempDisposable, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CDPSession } from "playwright"
import { launchBrowser } from "../../../packages/lapel/src/cli/dev/browser.ts"
import { fixtureNetwork } from "../../../packages/lapel/src/cli/fixture-network.ts"
import {
  type WorkerFixture,
  workerFixture,
} from "../../../packages/lapel/src/cli/fixture-worker.ts"
import { installedPackage } from "../../../packages/lapel/src/cli/installed-package.ts"
import { installedPage } from "../../../packages/lapel/src/cli/installed-page.ts"
import { requireOffline } from "../../../packages/lapel/src/cli/installed-scenario.ts"
import { openToolbar } from "../../../packages/lapel/src/cli/test-chrome.ts"

// Exercise the driver against a plain worker. No Lapel runtime code can hide a
// fault that reached the wrong call, and the worker reports what it observed.
requireOffline("chrome")
const origin = "https://fixture.test"
const installation = { network: "offline", origins: [origin] } as const
const source = `
const started = {
  date: Date.now(),
  globals: Object.keys(globalThis).filter((key) => /lapel/i.test(key)),
}
chrome.storage.local.get("count").then(
  () => { started.startup = "read" },
  () => { started.startup = "refused" },
)
const ticks = []
let interval
const run = {
  async set({ items }) { await chrome.storage.local.set(items); return "saved" },
  async read({ key }) { return (await chrome.storage.local.get(key))[key] ?? null },
  callback: ({ items }) => new Promise((resolve) => chrome.storage.local.set(items, () =>
    resolve(chrome.runtime.lastError ? "refused" : "saved"))),
  async started() { return started },
  async count() {
    const { count = 0 } = await chrome.storage.local.get("count")
    await chrome.storage.local.set({ count: count + 1 })
    return count + 1
  },
  async timers() {
    ticks.length = 0
    clearInterval(interval)
    setTimeout((name) => ticks.push(name), 60_000, "minute")
    setTimeout(async () => {
      ticks.push("first")
      await null
      setTimeout(() => ticks.push("chained"), 1000)
    }, 5000)
    clearTimeout(setTimeout(() => ticks.push("cancelled"), 10))
    interval = setInterval(() => ticks.push("interval"), 30_000)
    return "armed"
  },
  async ticks() { return ticks },
  async time() { return [Date.now(), new Date().getTime(), performance.now()] },
  async online() { return navigator.onLine },
  fetch: ({ url }) => fetch(url).then((response) => response.status, () => "failed"),
}
chrome.runtime.onMessage.addListener(() => {})
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?._tag !== "lapel/Worker" || message.payload?.reject) return
  const name = message.action.split("/")[1]
  run[name](message.payload ?? {}).then(respond, () => respond("refused"))
  return true
})
chrome.webNavigation.onCommitted.addListener(() => {})
`
await using scratch = await mkdtempDisposable(join(tmpdir(), "lapel-faults-"))
await Bun.write(
  join(scratch.path, "manifest.json"),
  JSON.stringify({
    manifest_version: 3,
    name: "Faults",
    version: "1",
    background: { service_worker: "worker.js" },
    action: { default_popup: "popup.html" },
    permissions: ["storage", "webNavigation"],
    host_permissions: [`${origin}/*`],
  }),
)
await Bun.write(join(scratch.path, "worker.js"), source)
await Bun.write(join(scratch.path, "popup.html"), '<!doctype html><script src="popup.js"></script>')
await Bun.write(join(scratch.path, "popup.js"), "globalThis.startedOnline = navigator.onLine")
await using context = await launchBrowser(true)
context.setDefaultTimeout(4000)
await context.route(/^https?:/, (route) => route.abort())
let prepared: WorkerFixture | undefined
await using pkg = await installedPackage(context, scratch.path, installation, (cdp: CDPSession) => {
  prepared = workerFixture(cdp, { clock: true })
  return prepared
})
const worker = prepared as WorkerFixture | undefined
assert(worker)
const network = await fixtureNetwork(context, installation, () => pkg.id)
await using doc = await installedPage(context, pkg, installation, () => network.online)
const found = context
  .pages()
  .find((tab) => tab.url() === `chrome-extension://${pkg.id}/manifest.json`)
assert(found)
const extension = found

async function ask(name: string, payload: object = {}): Promise<unknown> {
  return extension.evaluate((message) => chrome.runtime.sendMessage(message), {
    _tag: "lapel/Worker",
    action: `Capture/${name}`,
    payload,
  })
}
const started = async () =>
  (await ask("started")) as { date: number; startup: string; globals: string[] }
const time = async () => (await ask("time")) as [number, number, number]
const settled = (reply: Promise<unknown>) =>
  Promise.race([reply.then(() => true), Bun.sleep(300).then(() => false)])

// The package and the names visible to its worker stay as authored.
assert.equal(await readFile(join(pkg.root, "worker.js"), "utf8"), source)
const first = await started()
assert.deepEqual([first.startup, first.globals], ["read", []])

// Refuse only the named key, once, before anything reaches storage.
await worker.step({ op: "fault.refuseWrite", token: 1, key: "draft" })
assert.equal(await ask("set", { items: { other: 1 } }), "saved")
assert.equal(await ask("callback", { items: { draft: "callback" } }), "saved")
assert.equal(await ask("set", { items: { draft: "lost", sibling: 1 } }), "refused")
await worker.step({ op: "fault.expectInjected", token: 1 })
await assert.rejects(worker.step({ op: "fault.expectInjected", token: 1 }), /already confirmed/)
assert.equal(await ask("read", { key: "sibling" }), null)
assert.equal(await ask("set", { items: { draft: "kept" } }), "saved")
assert.equal(await ask("read", { key: "draft" }), "kept")

// Two faults for one key refuse two writes. A recovered fault refuses none.
for (const token of [2, 3, 4]) await worker.step({ op: "fault.refuseWrite", token, key: "draft" })
await worker.step({ op: "fault.recover", token: 4 })
const writes = []
for (let i = 0; i < 3; i++) writes.push(await ask("set", { items: { draft: i } }))
assert.deepEqual(writes, ["refused", "refused", "saved"])

// The driver's own storage page keeps working through a worker outage.
await worker.step({ op: "fault.storageUnavailable", token: 5 })
assert.equal(await ask("read", { key: "draft" }), "refused")
assert.equal(await ask("set", { items: { draft: "outage" } }), "refused")
assert.equal(
  await extension.evaluate(async () => (await chrome.storage.local.get("draft")).draft),
  2,
)
await worker.step({ op: "fault.expectInjected", token: 5 })
await worker.step({ op: "fault.recover", token: 5 })
assert.equal(await ask("read", { key: "draft" }), 2)

// The action runs even though its caller hears nothing. A rejected request and
// a different action leave the fault armed.
await worker.step({ op: "fault.dropReply", token: 6, action: "Capture/count" })
await ask("count", { reject: true })
assert.equal(await ask("read", { key: "draft" }), 2)
const lost = ask("count")
lost.catch(() => {})
await worker.step({ op: "fault.expectInjected", token: 6 })
assert.equal(await settled(lost), false)
assert.equal(await ask("count"), 2)

await worker.step({ op: "fault.holdReply", token: 7, action: "Capture/count" })
const late = ask("count")
await worker.step({ op: "fault.expectInjected", token: 7 })
assert.equal(await settled(late), false)
assert.equal(await ask("count"), 4)
await worker.step({ op: "fault.recover", token: 7 })
assert.equal(await late, 3)

// Time in this worker stops while the page and the browser keep running.
await doc.step({ op: "page.open", url: `${origin}/read`, html: "<p>Page</p>" })
await worker.step({ op: "clock.pause" })
const stopped = await time()
const page = await doc.active().evaluate(() => Date.now())
await Bun.sleep(120)
assert.deepEqual(await time(), stopped)
assert.ok((await doc.active().evaluate(() => Date.now())) > page + 100)
await ask("timers")
await worker.step({ op: "clock.advance", millis: 5999 })
assert.deepEqual(await ask("ticks"), ["first"])
await worker.step({ op: "clock.advance", millis: 1 })
assert.deepEqual(await ask("ticks"), ["first", "chained"])
await worker.step({ op: "clock.advance", millis: 54_000 })
assert.deepEqual(await ask("ticks"), ["first", "chained", "interval", "minute", "interval"])
const advanced = await time()
assert.deepEqual(
  advanced.map((value, index) => Math.round(value - (stopped[index] ?? 0))),
  [60_000, 60_000, 60_000],
)

// Fault and clock state outlive the worker, including its first startup read.
await worker.step({ op: "fault.storageUnavailable", token: 8 })
await pkg.terminate()
await doc.step({ op: "page.navigate", url: `${origin}/wake`, html: "<p>Wake</p>" })
await pkg.expectRunning()
await worker.step({ op: "fault.expectInjected", token: 8 })
const second = await started()
assert.equal(second.startup, "refused")
assert.equal(second.date, advanced[0])
await worker.step({ op: "fault.recover", token: 8 })
await worker.step({ op: "clock.resume" })
const [resumed] = await time()
assert.ok(resumed >= second.date && resumed < second.date + 5000)
await Bun.sleep(120)
assert.ok((await time())[0] >= resumed + 100)

// A restart destroys the channel of a held reply. Recovery cannot claim delivery.
await worker.step({ op: "fault.holdReply", token: 9, action: "Capture/count" })
const abandoned = ask("count").then(
  () => "replied",
  () => "closed",
)
await worker.step({ op: "fault.expectInjected", token: 9 })
await pkg.terminate()
assert.equal(await abandoned, "closed")
await doc.step({ op: "page.navigate", url: `${origin}/again`, html: "<p>Again</p>" })
await pkg.expectRunning()
await started()
await assert.rejects(worker.step({ op: "fault.recover", token: 9 }), /Held reply was lost/)

// Disconnect worker services, page responses and navigator.onLine together.
const service = { method: "GET", url: `${origin}/status` } as const
async function connect(op: "fixture.disconnect" | "fixture.reconnect") {
  await network.step({ op })
  await doc.connection(op === "fixture.reconnect")
}
await network.step({ op: "fixture.service", route: { ...service, json: { ready: true } } })
await connect("fixture.reconnect")
assert.deepEqual([await ask("online"), await ask("fetch", { url: service.url })], [true, 200])
await connect("fixture.disconnect")
assert.deepEqual([await ask("online"), await ask("fetch", { url: service.url })], [false, "failed"])
await assert.rejects(network.step({ op: "fixture.disconnect" }), /Unexpected connection change/)
await pkg.terminate()
await doc.step({
  op: "page.navigate",
  url: `${origin}/offline`,
  html: "<p>Offline</p>",
  responses: [{ url: `${origin}/items`, json: [] }],
})
await pkg.expectRunning()
assert.equal(await ask("online"), false)
await doc.step({ op: "page.fetch", url: `${origin}/items` })
{
  await using popup = await openToolbar(doc.active(), pkg.id)
  assert.equal(await popup.evaluate("startedOnline"), false)
  await connect("fixture.reconnect")
  assert.equal(await popup.evaluate("navigator.onLine"), true)
}
// Closing the popup dropped the override. The scenario applies it after every step.
await doc.connection(true)
assert.deepEqual([await ask("online"), await ask("fetch", { url: service.url })], [true, 200])
await doc.step({ op: "page.fetch", url: `${origin}/items` })

// A fault that never fires is a failure, and later steps still work.
await worker.step({ op: "fault.refuseWrite", token: 10, key: "never" })
await assert.rejects(worker.step({ op: "fault.expectInjected", token: 10 }), /Expected an injected/)
assert.equal(await ask("set", { items: { draft: "end" } }), "saved")
console.log(
  `Chrome ${context.browser()?.version()} verified worker storage refusal and outage, lost and late replies, a controlled worker clock, reconnection and faults across restarts`,
)
