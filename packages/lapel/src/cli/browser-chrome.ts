import type { BrowserContext, Frame, Page } from "playwright"
import { type BrowserStep, Refused } from "../testing/protocol.ts"
import type { Menus, ScenarioDriver, StepObservation } from "./browser-driver.ts"
import type { NativeDisplay } from "./chrome-native.ts"
import { newTabs } from "./chrome-newtab.ts"
import * as Observation from "./observations.ts"
import { storageCheckpoints, type StorageCheckpoints } from "./storage-checkpoints.ts"
import { openToolbar, resetStorage } from "./test-chrome.ts"

async function observe(predicate: () => Promise<boolean>) {
  const deadline = performance.now() + 4000
  do {
    if (await predicate()) return
    await Bun.sleep(30)
  } while (performance.now() < deadline)
  throw new Error("Browser expectation timed out")
}

// Serialized into the actual popup target. The protocol carries data only.
export async function interact(
  step: Extract<BrowserStep, { op: "popup.click" | "popup.expectText" | "newTab.expectText" }>,
  system: boolean,
) {
  const deadline = performance.now() + 4000
  while (performance.now() < deadline) {
    const el = document.querySelector(step.selector)
    if (document.readyState === "complete" && el instanceof HTMLElement && el.checkVisibility()) {
      if (step.op !== "popup.click") {
        if (step.contains ? el.textContent?.includes(step.text) : el.textContent === step.text)
          return true
      } else if (!el.matches(':disabled, [aria-disabled="true"]')) {
        if (!system) navigator.clipboard.writeText = async () => {}
        el.click()
        return true
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

async function stopWorker(context: BrowserContext, page: Page, id: string) {
  const session = await context.newCDPSession(page)
  let current: { versionId: string; runningStatus: string } | undefined
  session.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
    for (const worker of versions) {
      if (
        worker.scriptURL === `chrome-extension://${id}/worker.js` &&
        worker.status === "activated"
      )
        current = worker
    }
  })
  try {
    await session.send("ServiceWorker.enable")
    // A previous scenario or the idle timer may already have stopped the
    // worker. Require a positive observation of the activated version.
    await observe(
      async () => current?.runningStatus === "running" || current?.runningStatus === "stopped",
    )
    if (!current) throw new Error("Background worker unavailable")
    if (current.runningStatus === "stopped") return
    const { versionId } = current
    await session.send("ServiceWorker.stopWorker", { versionId })
    await observe(
      async () => current?.versionId === versionId && current.runningStatus === "stopped",
    )
  } finally {
    await session.detach()
  }
}

export async function documentFrame(page: Page, selector?: string): Promise<Frame> {
  if (!selector) return page.mainFrame()
  const handle = await page.locator(`css=${selector}`).elementHandle()
  try {
    const frame = await handle.contentFrame()
    if (frame?.url() !== "about:srcdoc") throw new Error("Expected fixture frame")
    return frame
  } finally {
    await handle.dispose()
  }
}

export async function chromeScenario(
  context: BrowserContext,
  id: string,
  display: NativeDisplay | undefined,
  menus: Menus,
  uses: readonly string[] = [],
): Promise<ScenarioDriver> {
  const pages: Page[] = []
  let popup: Awaited<ReturnType<typeof openToolbar>> | undefined
  let checkpoints: StorageCheckpoints | undefined
  const tabs = newTabs(context, id)
  async function close() {
    try {
      await popup?.[Symbol.asyncDispose]()
    } finally {
      try {
        await tabs[Symbol.asyncDispose]()
        await checkpoints?.[Symbol.asyncDispose]()
      } finally {
        await Promise.all(pages.map((page) => page.close()))
      }
    }
  }
  try {
    // Keep the extension storage page in the background throughout the case.
    const storage = await context.newPage()
    pages.push(storage)
    await resetStorage(storage, id)
    // A tab opened later would dismiss an open popup.
    if (uses.includes("storage")) checkpoints = await storageCheckpoints(context, id)
    await display?.clear()
    const page = await context.newPage()
    pages.push(page)
    page.setDefaultTimeout(4000)
    // A Frame can survive a full navigation. Invalidate probes whenever
    // its document changes, even if the replacement URL is identical.
    let sequence = 0
    const probes = new Map<Frame, Map<string, number>>()
    page.on("framenavigated", (frame) => {
      probes.delete(frame)
    })
    page.on("framedetached", (frame) => {
      probes.delete(frame)
    })
    let url: string | undefined
    let html = ""
    await page.route("**/*", (route) =>
      route.request().url() === url
        ? route.fulfill({
            contentType: "text/html",
            headers: {
              "content-security-policy":
                "default-src 'none'; frame-src 'self'; form-action 'none'; base-uri 'none'",
            },
            body: html,
          })
        : route.abort(),
    )
    return {
      [Symbol.asyncDispose]: close,
      async step(step): Promise<StepObservation> {
        if (step.op === "page.open" || step.op === "page.navigate") {
          if ((step.op === "page.open") === Boolean(url))
            throw new Error("Unexpected page operation")
          url = `https://${crypto.randomUUID()}.fixture.test/page`
          html = step.html
          await page.goto(url)
          await page.bringToFront()
          return Observation.fixture
        }
        // Opening a tab dismisses the toolbar popup.
        if (step.op === "newTab.open" && popup) throw new Refused("Close the popup first.")
        switch (step.op) {
          case "newTab.open":
          case "newTab.click":
          case "newTab.fill":
          case "newTab.expectText":
          case "newTab.expectAttached":
          case "newTab.expectAbsent":
          case "newTab.reload":
          case "newTab.close":
            await tabs.step(step)
            return Observation.playwright
          case "storage.seed":
          case "storage.expect":
          case "storage.expectFields":
          case "storage.expectAll":
          case "storage.expectAbsent":
          case "storage.expectRaw":
            checkpoints ??= await storageCheckpoints(context, id)
            await checkpoints.step(step)
            return step.op === "storage.seed" ? Observation.fixture : Observation.playwright
          case "background.terminate":
            await stopWorker(context, page, id)
            return Observation.cdp
          case "background.expectRunning":
            await observe(async () =>
              context
                .serviceWorkers()
                .some((worker) => worker.url() === `chrome-extension://${id}/worker.js`),
            )
            return Observation.playwright
        }
        if (!url || page.url() !== url)
          throw new Refused("Open a fixture page with page.open first.")
        switch (step.op) {
          case "page.selectText":
          case "page.click":
          case "page.expectAttached":
          case "page.expectAbsent": {
            const frame = await documentFrame(page, step.frame)
            const target = frame.locator(`css=${step.selector}`)
            if (step.op === "page.selectText") {
              await target.selectText()
              return Observation.fixture
            }
            if (step.op === "page.click") {
              await target.click()
              return Observation.playwright
            }
            const document = probes.get(frame) ?? new Map<string, number>()
            probes.set(frame, document)
            await target.waitFor({
              state: step.op === "page.expectAttached" ? "attached" : "detached",
            })
            if (probes.get(frame) !== document)
              throw new Error("Fixture navigated during observation")
            const probe = document.get(step.selector) ?? ++sequence
            document.set(step.selector, probe)
            return { ...Observation.playwright, probe }
          }
          case "keyboard.press": {
            if (!display) throw new Error("No private display")
            const commands = await storage.evaluate(() => chrome.commands.getAll())
            const keys = commands.find(({ name }) => name === step.command)?.shortcut
            if (!keys) throw new Error("Shortcut unavailable")
            await display.shortcut(page, step.command, keys, step.keys)
            return Observation.x11
          }
          case "menu.choose": {
            if (!display) throw new Error("No private display")
            await display.menu(
              page,
              step.menu,
              await documentFrame(page, step.frame),
              `css=${step.selector}`,
              step.kind,
              menus,
            )
            return Observation.x11
          }
          case "clipboard.expectText": {
            if (!display) throw new Error("No private clipboard")
            await observe(async () => {
              const actual = await display.clipboard()
              return step.contains ? actual.includes(step.text) : actual === step.text
            })
            return Observation.x11
          }
          case "popup.open":
            if (popup) throw new Error("Popup already open")
            popup = await openToolbar(page, id)
            return Observation.cdp
          case "popup.click":
          case "popup.expectText":
            if (
              !popup ||
              (await popup.evaluate(`(${interact})(${JSON.stringify(step)},${!!display})`)) !== true
            )
              throw new Error("Popup interaction failed")
            return step.op === "popup.click" ? Observation.fixture : Observation.cdp
          case "popup.close":
            if (!popup) throw new Error("Popup unavailable")
            await popup[Symbol.asyncDispose]()
            popup = undefined
            return Observation.cdp
          default:
            throw new Error("Expected an installed Chrome scenario")
        }
      },
    }
  } catch (cause) {
    await close()
    throw cause
  }
}
