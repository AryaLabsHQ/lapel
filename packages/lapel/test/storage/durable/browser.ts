import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import type { Page } from "playwright"
import { launchBrowser } from "../../../src/cli/dev/browser.ts"

/** Poll, since other pages and processes answer in their own time. */
export async function eventually<T>(read: () => Promise<T>, expected: T) {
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

/** Open the unpacked extension in `dist` with the profile kept in `directory`. */
export async function launch(dist: string, directory: string) {
  mkdirSync(directory, { recursive: true })
  // Chrome names an unpacked extension after its path.
  const id = [...createHash("sha256").update(dist).digest("hex").slice(0, 32)]
    .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
    .join("")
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
    async quit(expected: readonly string[] = []) {
      await context.close()
      assert.deepEqual(errors, expected)
    },
  }
}
export type Browser = Awaited<ReturnType<typeof launch>>

export const text = (page: Page) => page.locator("textarea").inputValue()
export const shows = (page: Page, selector: string, expected: string) =>
  eventually(() => page.locator(selector).innerText(), expected)
