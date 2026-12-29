import assert from "node:assert/strict"
import { mkdtempDisposableSync, realpathSync, renameSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import type { Page } from "playwright"
import { eventually, launch, shows, text } from "./durable/browser.ts"
import extension from "./durable/extension.ts"

using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "lapel-prepare-"))
const dist = join(temp.path, "dist")
await Effect.runPromise(build(extension, { outdir: dist }))

const shared = "lapel:document:Saved:note"

// Runs first in each page. Notes what the page asks of the browser and can hold back its changes.
await Bun.write(
  join(dist, "probe.js"),
  `
    globalThis.calls = []
    const late = location.search === "?late"
    const held = []
    globalThis.deliver = () => held.splice(0).forEach((send) => send())
    const { locks } = navigator
    const request = locks.request.bind(locks)
    locks.request = (name, ...rest) => (calls.push("lock " + name), request(name, ...rest))
    for (const area of ["local", "sync"]) {
      const store = chrome.storage[area]
      const get = store.get.bind(store)
      store.get = (keys) => (calls.push("read " + keys), get(keys))
    }
    const { onChanged } = chrome.storage
    const add = onChanged.addListener.bind(onChanged)
    const remove = onChanged.removeListener.bind(onChanged)
    const heard = new Map()
    onChanged.addListener = (listener) => {
      calls.push("listen")
      heard.set(listener, (...change) => {
        if (late) held.push(() => listener(...change))
        else listener(...change)
      })
      add(heard.get(listener))
    }
    onChanged.removeListener = (listener) => {
      if (!heard.has(listener)) return
      calls.push("unlisten")
      remove(heard.get(listener))
      heard.delete(listener)
    }
  `,
)
for (const name of ["newtab", "popup"]) {
  // The page's script waits, as if it were still loading.
  renameSync(join(dist, `${name}.js`), join(dist, `${name}-app.js`))
  await Bun.write(
    join(dist, `${name}.js`),
    `
      if (location.search === "?throws") throw new Error("Broken script")
      await new Promise((load) => { globalThis.load = load })
      await import("./${name}-app.js")
    `,
  )
  const file = Bun.file(join(dist, `${name}.html`))
  const html = (await file.text()).replace("<script", '<script src="probe.js"></script>\n<script')
  await Bun.write(file, html)
  await Bun.write(join(dist, `${name}-missing.html`), html.replace(`${name}.js`, "missing.js"))
  await Bun.write(join(dist, `${name}-rootless.html`), html.replace('id="root"', ""))
}

type Probe = { calls: string[]; load: () => void; deliver: () => void }
const calls = (page: Page) => page.evaluate(() => (globalThis as unknown as Probe).calls)
const load = (page: Page) => page.evaluate(() => (globalThis as unknown as Probe).load())
const deliver = (page: Page) => page.evaluate(() => (globalThis as unknown as Probe).deliver())
type Browser = Awaited<ReturnType<typeof launch>>
const locks = ({ observer }: Browser) =>
  observer.evaluate(async () => {
    const { held = [], pending = [] } = await navigator.locks.query()
    return { held: held.map(({ name }) => name), pending: pending.map(({ name }) => name) }
  })
const profile = (name: string) => launch(dist, join(temp.path, name))

/** Save as another page does, which needs the lock that all of them share. */
const saveElsewhere = ({ observer }: Browser, note: string) =>
  observer.evaluate(
    ([lock, note]) => navigator.locks.request(lock, () => chrome.storage.local.set({ note })),
    [shared, note] as const,
  )

async function documents() {
  const browser = await profile("documents")
  await browser.store("Old")

  // While the page's script is still loading, its own lock and listener are ready.
  const page = await browser.open("newtab.html")
  await eventually(async () => (await locks(browser)).held.length, 1)
  const [own = ""] = (await locks(browser)).held
  assert.match(String(own), /^draft:[0-9a-f-]{36}$/)
  assert.deepEqual(await calls(page), [`lock ${own}`, "listen"])
  assert.equal(await page.locator("main").count(), 0)

  // It neither holds nor waits for the shared lock, so another page can save.
  assert.deepEqual((await locks(browser)).pending, [])
  await saveElsewhere(browser, "Saved while loading")

  // Loaded, it keeps that lock and makes one read, under the shared one.
  await load(page)
  await page.locator("textarea").waitFor()
  assert.equal(await text(page), "Saved while loading")
  const opening = [`lock ${own}`, "listen", "listen", `lock ${shared}`, "read note"]
  assert.deepEqual(await calls(page), opening)
  assert.deepEqual((await locks(browser)).held, [own])

  // Its edits are recoverable under the lock it began with.
  const resume = await browser.pauseSaves()
  await page.locator("textarea").fill("Unsaved")
  await eventually(browser.drafts, ["Unsaved"])
  assert.equal(await browser.observer.evaluate((own) => own in localStorage, String(own)), true)
  await page.close()
  await eventually(async () => (await locks(browser)).held, [shared])
  await resume()

  // A page that never finishes loading leaves nothing behind either.
  const closed = await browser.open("newtab.html")
  await eventually(async () => (await locks(browser)).held.length, 1)
  await closed.close()
  await eventually(async () => (await locks(browser)).held, [])

  const next = await browser.open("newtab.html")
  await next.waitForFunction(() => "load" in globalThis)
  await load(next)
  await next.locator("textarea").waitFor()
  assert.equal(await text(next), "Unsaved")
  await eventually(browser.stored, "Unsaved")
  await browser.quit()
}

/** Another page's saves can be stored, and its lock free again, before this one hears of them. */
async function lateChanges() {
  const browser = await profile("late")
  await browser.store("Old")
  const page = await browser.open("newtab.html?late")
  await page.waitForFunction(() => "load" in globalThis)
  await saveElsewhere(browser, "Newer")
  await saveElsewhere(browser, "Newest")
  await load(page)
  await page.locator("textarea").waitFor()
  assert.equal(await text(page), "Newest")

  await page.locator("textarea").fill("Newest, edited")
  await eventually(browser.stored, "Newest, edited")
  await shows(page, "#state", "Saved")
  const other = await browser.open("newtab.html")
  await other.waitForFunction(() => "load" in globalThis)
  await load(other)
  await other.locator("textarea").waitFor()
  assert.equal(await text(other), "Newest, edited")

  // The news arrives at last. None of it undoes the edit or starts a conflict.
  await deliver(page)
  await Bun.sleep(500)
  assert.equal(await text(page), "Newest, edited")
  await shows(page, "#state", "Saved")
  assert.equal(await browser.stored(), "Newest, edited")

  // With the change still unheard, an edit of the older text can't replace what's stored.
  await saveElsewhere(browser, "Theirs")
  await page.locator("textarea").fill("Mine")
  await shows(page, "#state", "Conflict")
  assert.equal(await browser.stored(), "Theirs")
  await browser.quit()
}

async function preferences() {
  const browser = await profile("preferences")
  await browser.observer.evaluate(() => chrome.storage.sync.set({ theme: "dark", size: 2 }))
  const open = async () => {
    const page = await browser.open("popup.html")
    await page.waitForFunction(() => "load" in globalThis)
    assert.deepEqual(await calls(page), ["listen", "read size,theme"])
    return page
  }

  // The first read was made while the script loaded, and isn't made again.
  const page = await open()
  await load(page)
  await shows(page, "#values", '{"theme":"dark","size":2}')
  assert.deepEqual(await calls(page), ["listen", "read size,theme", "listen", "unlisten"])
  await page.locator("#larger").click()
  await eventually(browser.synced, { theme: "dark", size: 3 })

  // One that has been overtaken is made again.
  const outdated = await open()
  await browser.observer.evaluate(() => chrome.storage.sync.set({ size: 9 }))
  await eventually(async () => (await calls(outdated)).at(-1), "unlisten")
  await load(outdated)
  await shows(outdated, "#values", '{"theme":"dark","size":9}')
  const reads = (await calls(outdated)).filter((call) => call.startsWith("read"))
  assert.equal(reads.length, 2)
  await browser.quit()
}

async function failures() {
  const browser = await profile("failures")
  for (const file of ["newtab-missing.html", "newtab.html?throws", "newtab-rootless.html"]) {
    const page = await browser.open(file)
    // Chrome can report the page before its first script has run.
    await page.waitForFunction(() => "calls" in globalThis)
    if (file === "newtab-rootless.html") {
      await page.waitForFunction(() => "load" in globalThis)
      assert.equal((await locks(browser)).held.length, 1)
      await load(page)
    }
    await eventually(async () => (await calls(page)).slice(1), ["listen", "unlisten"])
    await eventually(async () => await locks(browser), { held: [], pending: [] })
    await page.close()
  }
  await browser.quit(["Broken script", "Missing newtab root"])
}

// Separate profiles, so they can run at once.
await Promise.all([documents(), lateChanges(), preferences(), failures()])
console.log("prepared startup: ok")
