import type { BrowserContext, Page } from "playwright"
import { type BrowserStep, Refused } from "../testing/protocol.ts"
import { interact } from "./browser-chrome.ts"

type TabStep = Extract<BrowserStep, { op: `newTab.${string}` }>

/** Tabs Chrome opened through chrome://newtab, each verified to be this extension's page. */
export function newTabs(context: BrowserContext, id: string) {
  const origin = `chrome-extension://${id}/`
  const pages = new Map<number, Page>()

  // A navigation elsewhere must not let a later step act on another document.
  function open(token: number) {
    const page = pages.get(token)
    if (!page || page.isClosed()) throw new Refused("This new tab is not open.")
    if (!page.url().startsWith(origin)) throw new Error("The new tab left the extension")
    return page
  }

  async function served(page: Page) {
    if (
      page.url() !== `${origin}newtab.html` ||
      (await page.evaluate(() => chrome.runtime?.id)) !== id
    )
      throw new Error("Chrome did not serve this extension's new tab page")
  }

  return {
    async step(step: TabStep) {
      if (step.op === "newTab.open") {
        if (pages.has(step.token)) throw new Error("Duplicate new tab")
        const page = await context.newPage()
        pages.set(step.token, page)
        page.setDefaultTimeout(4000)
        await page.goto("chrome://newtab")
        return served(page)
      }
      const page = open(step.token)
      if (step.op === "newTab.close") {
        pages.delete(step.token)
        return page.close()
      }
      if (step.op === "newTab.reload") {
        await page.reload()
        return served(page)
      }
      const target = page.locator(`css=${step.selector}`)
      switch (step.op) {
        case "newTab.click":
          return target.click()
        case "newTab.fill":
          return target.fill(step.value)
        case "newTab.expectAttached":
          return target.waitFor({ state: "attached" })
        case "newTab.expectAbsent":
          return target.waitFor({ state: "detached" })
        case "newTab.expectText":
          // The popup's rule: the first match, visible, compared by textContent.
          if (!(await page.evaluate(`(${interact})(${JSON.stringify(step)},true)`)))
            throw new Error("New tab text did not match")
      }
    },
    async [Symbol.asyncDispose]() {
      const open = [...pages.values()]
      pages.clear()
      await Promise.all(open.map((page) => page.close()))
    },
  }
}
