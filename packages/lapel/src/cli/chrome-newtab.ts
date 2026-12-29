import type { BrowserContext, Dialog, Page } from "playwright"
import { type BrowserStep, Refused } from "../testing/protocol.ts"
import { interact } from "./browser-chrome.ts"
import type { StepObservation } from "./browser-driver.ts"
import { pageTarget } from "./chrome-target.ts"
import { pageFaults } from "./fixture-fault.ts"
import * as Observation from "./observations.ts"
import { tabControl } from "./overlay-controls.ts"

type TabStep = Extract<BrowserStep, { op: `newTab.${string}` }>

/** Use up what is left of the origin's own quota. */
function fillStorage() {
  const key = "lapel/fill"
  let value = ""
  // Chrome allows about five million characters. Halve the step until none fits.
  for (let size = 1 << 22; size >= 1;) {
    try {
      const longer = value + "x".repeat(size)
      localStorage.setItem(key, longer)
      value = longer
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "QuotaExceededError")) throw error
      size >>= 1
    }
  }
}

/** Tabs Chrome opened through chrome://newtab, each verified to be this extension's page. */
export function newTabs(context: BrowserContext, id: string) {
  const origin = `chrome-extension://${id}/`
  const tabs = new Map<number, ReturnType<typeof tab>>()

  function tab(page: Page) {
    let answer: string | false | undefined
    let faults: ReturnType<typeof pageFaults> | undefined
    page.setDefaultTimeout(4000)
    page.on("dialog", async (dialog: Dialog) => {
      const type = dialog.type()
      const reply = type === "beforeunload" ? "" : type === "alert" ? false : answer
      if (type === "prompt" || type === "confirm") answer = undefined
      // The page can close with its dialog open. Any other failure leaves the
      // dialog blocking the page, so the next step fails.
      await (typeof reply === "string" ? dialog.accept(reply) : dialog.dismiss()).catch(
        () => undefined,
      )
    })
    return {
      page,
      answered() {
        if (answer !== undefined) throw new Refused("No dialog used the earlier answer.")
      },
      answer(next: string | false) {
        answer = next
      },
      async faults(step: Extract<TabStep, { op: "newTab.fault" }>) {
        faults ??= pageFaults(pageTarget(page, await context.newCDPSession(page)), id)
        await faults(step)
      },
    }
  }

  // A navigation elsewhere must not let a later step act on another document.
  function open(token: number) {
    const found = tabs.get(token)
    if (!found || found.page.isClosed()) throw new Refused("This new tab is not open.")
    if (!found.page.url().startsWith(origin)) throw new Error("The new tab left the extension")
    return found
  }

  async function served(page: Page) {
    if (
      page.url() !== `${origin}newtab.html` ||
      (await page.evaluate(() => chrome.runtime?.id)) !== id
    )
      throw new Error("Chrome did not serve this extension's new tab page")
  }

  async function act(step: TabStep): Promise<StepObservation> {
    if (step.op === "newTab.open") {
      if (tabs.has(step.token)) throw new Error("Duplicate new tab")
      const page = await context.newPage()
      tabs.set(step.token, tab(page))
      await page.goto("chrome://newtab")
      await served(page)
      return Observation.playwright
    }
    const current = open(step.token)
    const { page } = current
    switch (step.op) {
      case "newTab.close":
      case "newTab.leave":
        current.answered()
        tabs.delete(step.token)
        // Leaving runs the page's own departure handlers, then nothing else of it.
        if (step.op === "newTab.leave") await page.goto("about:blank", { waitUntil: "commit" })
        await page.close()
        return Observation.playwright
      case "newTab.reload":
        current.answered()
        await page.reload()
        await served(page)
        return Observation.playwright
      case "newTab.dialog":
        current.answered()
        current.answer(step.answer)
        return Observation.playwright
      case "newTab.media":
        await page.emulateMedia(step.media)
        return Observation.playwright
      case "newTab.fillRecovery":
        await page.evaluate(fillStorage)
        return Observation.playwright
      case "newTab.fault":
        await current.faults(step)
        return Observation.fixture
      case "newTab.control":
        await tabControl(page, step.control)
        if (step.control.kind !== "click" || !step.control.close) return Observation.playwright
        break
      case "newTab.click":
        if (!step.close) {
          await page.locator(`css=${step.selector}`).click()
          return Observation.playwright
        }
        await tabControl(page, {
          kind: "click",
          locator: { selector: step.selector },
          close: true,
        })
        break
      case "newTab.fill":
        await page.locator(`css=${step.selector}`).fill(step.value)
        return Observation.playwright
      case "newTab.expectAttached":
      case "newTab.expectAbsent":
        await page
          .locator(`css=${step.selector}`)
          .waitFor({ state: step.op === "newTab.expectAttached" ? "attached" : "detached" })
        return Observation.playwright
      case "newTab.expectText":
        // The popup's rule: the first match, visible, compared by textContent.
        if (!(await page.evaluate(`(${interact})(${JSON.stringify(step)},true)`)))
          throw new Error("New tab text did not match")
        return Observation.playwright
    }
    current.answered()
    tabs.delete(step.token)
    return { ...Observation.playwright, closed: "same-task" }
  }

  return {
    step: act,
    /**
     * Take over the new tabs Chrome restored, in the order of their tabs. Resolves to the
     * other pages, such as the driver's own, which nobody uses again.
     */
    async restore(tokens: readonly number[]) {
      const deadline = performance.now() + 8000
      // Chrome also restores web pages and the driver's own extension pages.
      const restored = () => context.pages().filter((page) => page.url() === `${origin}newtab.html`)
      let pages = restored()
      while (pages.length < tokens.length && performance.now() < deadline) {
        await Bun.sleep(30)
        pages = restored()
      }
      const ordered: { page: Page; index: number }[] = []
      for (const page of pages) {
        await served(page)
        const index = await page.evaluate(async () => (await chrome.tabs.getCurrent())?.index)
        if (index === undefined) throw new Error("Chrome did not restore a tab")
        ordered.push({ page, index })
      }
      ordered.sort((a, b) => a.index - b.index)
      if (ordered.length !== tokens.length)
        throw new Error("Chrome did not restore exactly the open new tabs")
      for (const [index, token] of tokens.entries()) {
        const page = ordered[index]?.page
        if (page) tabs.set(token, tab(page))
      }
      return context.pages().filter((page) => !pages.includes(page))
    },
    /** Fail if a dialog that a case prepared for never opened. */
    answered() {
      for (const current of tabs.values()) current.answered()
    },
    async [Symbol.asyncDispose]() {
      const open = [...tabs.values()]
      tabs.clear()
      await Promise.all(open.map(({ page }) => page.close()))
      for (const current of open) current.answered()
    },
  }
}
