import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempDisposableSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import type { Page } from "playwright"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import extension from "./durable/extension.ts"

using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "lapel-durable-"))
const dist = join(temp.path, "dist")
await Effect.runPromise(build(extension, { outdir: dist }))
// Chrome names an unpacked extension after its path.
const id = [...createHash("sha256").update(dist).digest("hex").slice(0, 32)]
  .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
  .join("")

/** Poll, since other pages and processes answer in their own time. */
async function eventually<T>(read: () => Promise<T>, expected: T) {
  const deadline = Date.now() + 10_000
  while (true) {
    const found = await read()
    try {
      return assert.deepEqual(found, expected)
    } catch (error) {
      if (Date.now() > deadline) throw error
      await Bun.sleep(25)
    }
  }
}

async function launch(name: string) {
  const directory = join(temp.path, name)
  mkdirSync(directory, { recursive: true })
  const context = await launchBrowser(true, undefined, { directory, extension: dist })
  const errors: string[] = []
  // An extension page that runs none of the extension's code.
  const observer = await context.newPage()
  await observer.goto(`chrome-extension://${id}/manifest.json`)

  async function open(file: string) {
    const [page] = await Promise.all([
      context.waitForEvent("page"),
      // A page may close itself only if a script opened it. With an opener it would reuse a window
      // that has no extension APIs.
      observer.evaluate(
        (url) => void window.open(url, "_blank", "noopener"),
        `chrome-extension://${id}/${file}`,
      ),
    ])
    page.on("pageerror", ({ message }) => errors.push(message))
    return page
  }
  async function note(hash = "") {
    const page = await open(`newtab.html${hash}`)
    await page.locator("#state", { hasText: /^(Saved|Unsaved)$/ }).waitFor()
    await page.locator("textarea").waitFor()
    return page
  }
  return {
    observer,
    open,
    note,
    stored: () =>
      observer.evaluate(async () => (await chrome.storage.local.get("note")).note as unknown),
    store: (note: string) => observer.evaluate((note) => chrome.storage.local.set({ note }), note),
    synced: () => observer.evaluate(() => chrome.storage.sync.get()),
    drafts: () =>
      observer.evaluate(() =>
        Object.entries(localStorage).flatMap(([key, copy]) =>
          key.startsWith("draft:") ? [JSON.parse(String(copy)).content as unknown] : [],
        ),
      ),
    /** Keep every page from saving, so edits made meanwhile are certain to overlap. */
    async pauseSaves() {
      await observer.evaluate(
        () =>
          new Promise<void>((held) => {
            void navigator.locks.request("lapel:document:Saved:note", () => {
              held()
              return new Promise<void>((release) => Object.assign(window, { release }))
            })
          }),
      )
      return () => observer.evaluate(() => (window as unknown as { release: () => void }).release())
    },
    async quit() {
      await context.close()
      assert.deepEqual(errors, [])
    },
  }
}
type Browser = Awaited<ReturnType<typeof launch>>

const text = (page: Page) => page.locator("textarea").inputValue()
const shows = (page: Page, selector: string, expected: string) =>
  eventually(() => page.locator(selector).innerText(), expected)

/** Edit, then leave in the same task, before the page can finish anything asynchronous. */
const editAndLeave = (page: Page, content: string, how: "close" | "reload" | "navigate") =>
  page.evaluate(
    ({ content, how }) => {
      const area = document.querySelector("textarea")
      if (!area) throw new Error("No editor")
      area.value = content
      area.dispatchEvent(new Event("input", { bubbles: true }))
      if (how === "close") window.close()
      else if (how === "reload") location.reload()
      else location.href = "manifest.json"
    },
    { content, how },
  )

async function leaving() {
  let browser = await launch("leaving")
  let page = await browser.note()
  await eventually(browser.stored, "Welcome")

  await Promise.all([page.waitForEvent("close"), editAndLeave(page, "Closed", "close")])
  assert.deepEqual([await browser.stored(), await browser.drafts()], ["Welcome", ["Closed"]])
  page = await browser.note()
  assert.equal(await text(page), "Closed")
  await eventually(browser.stored, "Closed")
  await eventually(browser.drafts, [])

  await Promise.all([page.waitForEvent("load"), editAndLeave(page, "Reloaded", "reload")])
  await eventually(() => text(page), "Reloaded")
  await eventually(browser.stored, "Reloaded")

  await Promise.all([page.waitForURL("**/manifest.json"), editAndLeave(page, "Left", "navigate")])
  await page.goBack()
  await eventually(() => text(page), "Left")
  await eventually(browser.stored, "Left")

  // Nothing may save this edit before the browser is gone.
  await browser.pauseSaves()
  await page.locator("textarea").fill("Quit")
  assert.equal(await browser.stored(), "Left")
  await browser.quit()
  browser = await launch("leaving")
  assert.deepEqual([await browser.stored(), await browser.drafts()], ["Left", ["Quit"]])
  page = await browser.note()
  assert.equal(await text(page), "Quit")
  await eventually(browser.stored, "Quit")
  await browser.quit()
}

/** Edit in two pages before either can save. Returns the page left with the conflict. */
async function collide(browser: Browser, pages: readonly [Page, Page], round: string) {
  const [first, second] = [`${round} in one tab`, `${round} in the other`]
  const resume = await browser.pauseSaves()
  await pages[0].locator("textarea").fill(first)
  await pages[1].locator("textarea").fill(second)
  await resume()
  const states = () => Promise.all(pages.map((page) => page.locator("#state").innerText()))
  await eventually(async () => (await states()).sort(), ["Conflict", "Saved"])
  return (await states())[0] === "Conflict"
    ? { page: pages[0], other: pages[1], mine: first, theirs: second }
    : { page: pages[1], other: pages[0], mine: second, theirs: first }
}

async function together() {
  const browser = await launch("together")
  const pages = [await browser.note(), await browser.note()] as const
  await pages[0].locator("textarea").fill("Shared")
  await eventually(() => text(pages[1]), "Shared")
  await pages[1].locator("textarea").fill("Shared back")
  await eventually(() => text(pages[0]), "Shared back")
  for (const page of pages) await shows(page, "#state", "Saved")

  for (const choice of ["mine", "theirs", "both"] as const) {
    const { page, other, mine, theirs } = await collide(browser, pages, choice)
    assert.equal(await text(page), mine)
    assert.equal(await browser.stored(), theirs)
    await page.locator(`#${choice}`).click()
    const expected = { mine, theirs, both: `${theirs}\n${mine}` }[choice]
    await shows(page, "#state", "Saved")
    assert.equal(await text(page), expected)
    await eventually(browser.stored, expected)
    await eventually(() => text(other), expected)
    await shows(other, "#state", "Saved")
    await eventually(browser.drafts, [])
  }

  const resume = await browser.pauseSaves()
  await Promise.all(
    pages.map((page, index) =>
      Promise.all([page.waitForEvent("close"), editAndLeave(page, `Tab ${index}`, "close")]),
    ),
  )
  assert.deepEqual((await browser.drafts()).sort(), ["Tab 0", "Tab 1"])
  await resume()
  const page = await browser.note()
  assert.deepEqual((await text(page)).split("\n").sort(), ["Tab 0", "Tab 1"])
  await eventually(browser.stored, await text(page))
  await eventually(browser.drafts, [])
  await page.close()

  // Another page saves after this one rendered, and before its editor attached.
  await browser.store("Rendered")
  const late = await browser.note("#late")
  assert.equal(await text(late), "Rendered")
  await browser.store("Newer")
  await eventually(() => text(late), "Newer")
  await late.locator("textarea").fill("Newer, edited")
  await eventually(browser.stored, "Newer, edited")
  await shows(late, "#state", "Saved")

  // storage.local refuses the save.
  await browser.observer.evaluate(async () => {
    const free = chrome.storage.local.QUOTA_BYTES - (await chrome.storage.local.getBytesInUse())
    await chrome.storage.local.set({ filler: "x".repeat(free - 200) })
  })
  const long = "Too long. ".repeat(100)
  await late.locator("textarea").fill(long)
  await shows(late, "#state", "Failed")
  await shows(late, "#limit", "Space")
  await shows(late, "#recoverable", "true")
  assert.equal(await browser.stored(), "Newer, edited")
  await browser.observer.evaluate(() => chrome.storage.local.remove("filler"))
  await late.locator("#retry").click()
  await shows(late, "#state", "Saved")
  assert.equal(await browser.stored(), long)

  // localStorage refuses the copy.
  await browser.observer.evaluate(() => {
    for (let size = 4 * 1024 * 1024; size >= 1; size = Math.floor(size / 2))
      for (let index = 0; ; index++)
        try {
          localStorage.setItem(`filler${size}:${index}`, "x".repeat(size))
        } catch {
          break
        }
  })
  const release = await browser.pauseSaves()
  await late.locator("textarea").fill("No copy")
  await shows(late, "#recoverable", "false")
  await release()
  await shows(late, "#state", "Saved")
  await shows(late, "#recoverable", "true")
  assert.equal(await browser.stored(), "No copy")
  await browser.quit()
}

async function preferences() {
  const browser = await launch("preferences")
  let page = await browser.open("popup.html")
  await shows(page, "#values", '{"theme":"system","size":1}')
  await Promise.all([
    page.waitForEvent("close"),
    page.evaluate(() => {
      const theme = document.querySelector<HTMLInputElement>("#theme")
      if (!theme) throw new Error("No theme")
      theme.value = "dark"
      theme.dispatchEvent(new Event("input", { bubbles: true }))
      document.querySelector<HTMLButtonElement>("#larger")?.click()
      window.close()
    }),
  ])
  await eventually(browser.synced, { theme: "dark", size: 2 })

  page = await browser.open("popup.html")
  await shows(page, "#values", '{"theme":"dark","size":2}')
  await browser.observer.evaluate(() => chrome.storage.sync.set({ size: 5 }))
  await shows(page, "#values", '{"theme":"dark","size":5}')

  const large = "x".repeat(9000)
  await page.locator("#theme").fill(large)
  await shows(page, "#failure", "ItemSize")
  await shows(page, "#unsaved", "theme")
  await page.locator("#larger").click()
  await eventually(browser.synced, { theme: "dark", size: 6 })
  await shows(page, "#unsaved", "theme")
  await page.locator("#theme").fill("light")
  await shows(page, "#unsaved", "")
  await shows(page, "#failure", "")
  await eventually(browser.synced, { theme: "light", size: 6 })

  const refusal = await browser.observer.evaluate(async () => {
    for (let index = 0; index < 200; index++)
      try {
        await chrome.storage.sync.set({ index })
      } catch (error) {
        return String(error)
      }
    return "none"
  })
  assert.match(refusal, /MAX_WRITE_OPERATIONS_PER_MINUTE/)
  await page.locator("#larger").click()
  await shows(page, "#failure", "WriteRate")
  await shows(page, "#unsaved", "size")
  await shows(page, "#values", '{"theme":"light","size":7}')
  assert.equal((await browser.synced()).size, 6)
  await browser.quit()
}

// Separate profiles, so they can run at once.
await Promise.all([leaving(), together(), preferences()])
console.log("durable storage: ok")
