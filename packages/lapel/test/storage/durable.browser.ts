import assert from "node:assert/strict"
import { cpSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import type { Page } from "playwright"
import { type Browser, eventually, launch as open, shows, text } from "./durable/browser.ts"
import extension from "./durable/extension.ts"

using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "lapel-durable-"))
const prepared = join(temp.path, "prepared")
await Effect.runPromise(build(extension, { outdir: prepared }))
// The same pages without their startup scripts, as an extension that prepares nothing has them.
const plain = join(temp.path, "plain")
cpSync(prepared, plain, { recursive: true })
for (const name of ["newtab", "popup"]) {
  const file = join(plain, `${name}.html`)
  const html = readFileSync(file, "utf8")
  const without = html.replace(`<script src="${name}-startup.js"></script>\n`, "")
  assert.notEqual(without, html)
  writeFileSync(file, without)
}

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

async function leaving(dist: string) {
  const launch = (name: string) => open(dist, join(temp.path, `${name}-${basename(dist)}`))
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

async function together(dist: string) {
  const browser = await open(dist, join(temp.path, `together-${basename(dist)}`))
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

async function preferences(dist: string) {
  const browser = await open(dist, join(temp.path, `preferences-${basename(dist)}`))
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
await Promise.all(
  [prepared, plain].flatMap((dist) => [leaving(dist), together(dist), preferences(dist)]),
)
console.log("durable storage: ok")
