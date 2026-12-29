import type { BrowserContext, Frame, Page } from "playwright"
import { fixtureDocument } from "../testing/fixture-protocol.ts"
import { type BrowserStep, Refused } from "../testing/protocol.ts"
import type { Menus, ScenarioDriver, StepObservation } from "./browser-driver.ts"
import { chromeControl, pressChord } from "./chrome-controls.ts"
import type { NativeDisplay } from "./chrome-native.ts"
import { newTabs } from "./chrome-newtab.ts"
import { shortcutSettings } from "./chrome-shortcuts.ts"
import { observe } from "./chrome-target.ts"
import { pageFaults } from "./fixture-fault.ts"
import { isInput } from "./journey.ts"
import * as Observation from "./observations.ts"
import { storageCheckpoints, type StorageCheckpoints } from "./storage-checkpoints.ts"
import { openToolbar, resetStorage, ToolbarClosed } from "./test-chrome.ts"

type Popup = Awaited<ReturnType<typeof openToolbar>>
type PopupStep = Extract<BrowserStep, { op: "popup.click" | "popup.expectText" }>

// Serialized into the actual popup target. The protocol carries data only.
export async function interact(
  step: PopupStep | Extract<BrowserStep, { op: "newTab.expectText" }>,
  system: boolean,
  dispatch = true,
) {
  const deadline = performance.now() + 4000
  while (performance.now() < deadline) {
    const el = document.querySelector(step.selector)
    if (document.readyState === "complete" && el instanceof HTMLElement && el.checkVisibility()) {
      if (step.op !== "popup.click") {
        if (step.contains ? el.textContent?.includes(step.text) : el.textContent === step.text)
          return true
      } else if (!el.matches(':disabled, [aria-disabled="true"]')) {
        if (!dispatch) return true
        if (!system) navigator.clipboard.writeText = async () => {}
        el.click()
        return true
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

/** Read or click the popup's first match. Resolves to the click's own evidence. */
export async function interactWithPopup(
  popup: Popup,
  step: PopupStep,
  system: boolean,
): Promise<StepObservation> {
  const run = (dispatch: boolean) =>
    popup.evaluate(`(${interact})(${JSON.stringify(step)},${system},${dispatch})`)
  if (step.op === "popup.expectText") {
    if ((await run(false)) !== true) throw new Error("Popup interaction failed")
    return Observation.cdp
  }
  if (step.close || step.command) {
    // Even an isolated browser must not reach the user's clipboard.
    if (!system) await popup.evaluate("navigator.clipboard.writeText = async () => {}")
    await chromeControl(
      { send: popup.send, closing: popup, search: { first: true } },
      {
        kind: "click",
        locator: { selector: step.selector },
        ...(step.close && { close: step.close }),
      },
    )
    return { ...Observation.cdp, ...(step.close && { closed: "same-task" }) }
  }
  // Wait before clicking, so a popup that closes meanwhile cannot pass for a click that closed it.
  if ((await run(false)) !== true) throw new Error("Popup interaction failed")
  try {
    if ((await run(true)) !== true) throw new Error("Popup interaction failed")
  } catch (error) {
    if (!(error instanceof ToolbarClosed && error.dispatched)) throw error
  }
  return Observation.fixture
}

/** Read the first match once it is visible, without focusing the page or closing a popup. */
export async function expectPageText(
  page: Page,
  step: Extract<BrowserStep, { op: "page.expectText" }>,
) {
  await observe(() =>
    page.locator(`css=${step.selector}`).evaluateAll(([element], { text, contains }) => {
      if (!element?.checkVisibility()) return false
      const actual = element.textContent ?? ""
      return contains ? actual.includes(text) : actual === text
    }, step),
  )
}

/** Its probe cannot collide with a selector's own, because no selector looks like this. */
export const textProbe = (selector: string) => JSON.stringify(["text", selector])

/**
 * Go back one entry and report whether Chrome restored that page from its back/forward cache.
 * Chrome says so when the navigation commits. Nothing is inferred from the page.
 */
export async function goBack(page: Page) {
  const session = await page.context().newCDPSession(page)
  try {
    let restored: boolean | undefined
    session.on("Page.frameNavigated", ({ frame, type }) => {
      if (!frame.parentId) restored = type === "BackForwardCacheRestore"
    })
    await session.send("Page.enable")
    await page.goBack({ waitUntil: "commit" })
    await observe(async () => restored !== undefined)
    if (!restored) await page.waitForLoadState("load")
    return restored === true
  } finally {
    await session.detach()
  }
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

const closePages = (pages: readonly Page[]) => Promise.all(pages.map((page) => page.close()))

interface ScenarioOptions {
  readonly uses?: readonly string[] | undefined
  /** This case owns the profile. Quit the browser gracefully and at once. */
  readonly quit?: () => Promise<void>
  /** Keep what an earlier run of the same case stored. */
  readonly restarted?: boolean
  /** Take over the new tabs Chrome restored. */
  readonly tokens?: readonly number[]
}

const policy = "default-src 'none'; frame-src 'self'; form-action 'none'; base-uri 'none'"

export async function chromeScenario(
  context: BrowserContext,
  id: string,
  display: NativeDisplay | undefined,
  menus: Menus,
  { uses = [], quit, restarted, tokens }: ScenarioOptions = {},
): Promise<ScenarioDriver> {
  let popup: Popup | undefined
  let popupFaults: ReturnType<typeof pageFaults> | undefined
  let checkpoints: StorageCheckpoints | undefined
  const tabs = newTabs(context, id)
  const settings = shortcutSettings(context)
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(() => settings.close())
  // Pages the extension opened itself could still write to storage after a reset.
  async function closeLeftovers() {
    await closePages(
      context.pages().filter((page) => page.url().startsWith(`chrome-extension://${id}/`)),
    )
  }
  cleanup.defer(closeLeftovers)
  if (tokens) {
    const others = await tabs.restore(tokens)
    // Chrome with a window quits when its last page closes. Leave a blank one, as a launch does.
    await context.newPage()
    await closePages(others)
  } else {
    await closeLeftovers()
    await settings.close()
  }
  // Keep the extension storage page in the background throughout the case.
  const storage = await context.newPage()
  cleanup.defer(() => storage.close())
  if (restarted) await storage.goto(`chrome-extension://${id}/manifest.json`)
  else await resetStorage(storage, id)
  // A tab opened later would dismiss an open popup.
  if (uses.includes("storage")) checkpoints = await storageCheckpoints(context, id)
  cleanup.defer(async () => checkpoints?.[Symbol.asyncDispose]())
  await display?.clear()
  const page = await context.newPage()
  cleanup.defer(() => page.close())
  cleanup.use(tabs)
  cleanup.defer(async () => popup?.[Symbol.asyncDispose]())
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
  // The current document is last. Going back needs the earlier ones.
  const documents: { url: string; response: ReturnType<typeof fixtureDocument> }[] = []
  await page.route("**/*", (route) => {
    const document = documents.at(-1)
    return route.request().url() === document?.url
      ? route.fulfill(document.response)
      : route.abort()
  })

  async function probed(frame: Frame, key: string, check: () => Promise<void>) {
    const document = probes.get(frame) ?? new Map<string, number>()
    probes.set(frame, document)
    await check()
    if (probes.get(frame) !== document) throw new Error("Fixture navigated during observation")
    const probe = document.get(key) ?? ++sequence
    document.set(key, probe)
    return { ...Observation.playwright, probe }
  }

  // What a later check compares with: the state just before the latest input, or
  // before the first page that opened without one.
  let entered = false
  let marked = false
  let clipboard: string | undefined
  async function mark(input: boolean) {
    if (entered && !input) return
    entered = input
    clipboard = undefined
    if (checkpoints) {
      await checkpoints.baseline()
      marked = true
    }
    if (display && input && uses.includes("clipboard")) clipboard = await display.clipboard()
  }

  async function step(step: BrowserStep): Promise<StepObservation> {
    if (step.op === "page.open" || step.op === "page.navigate") {
      if ((step.op === "page.open") === documents.length > 0)
        throw new Error("Unexpected page operation")
      const scheme = "body" in step && step.secure === false ? "http" : "https"
      const url = `${scheme}://${crypto.randomUUID()}.fixture.test/page`
      documents.push({ url, response: fixtureDocument(step, policy) })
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
      case "newTab.control":
      case "newTab.dialog":
      case "newTab.media":
      case "newTab.leave":
      case "newTab.fillRecovery":
      case "newTab.fault":
        if (step.op === "newTab.open") await mark(false)
        if (
          step.op === "newTab.click" ||
          step.op === "newTab.fill" ||
          (step.op === "newTab.control" && isInput(step.control.kind))
        )
          await mark(true)
        return tabs.step(step)
      case "storage.seed":
      case "storage.expect":
      case "storage.expectFields":
      case "storage.expectAll":
      case "storage.expectAbsent":
      case "storage.expectRaw": {
        checkpoints ??= await storageCheckpoints(context, id)
        const changed = await checkpoints.step(step)
        if (step.op === "storage.seed") return Observation.fixture
        return { ...Observation.playwright, ...(marked && { changed }) }
      }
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
      case "browser.restart":
      case "browser.restore":
        if (!quit) throw new Refused("Declare this operation's service in uses.")
        tabs.answered()
        await quit()
        return Observation.cdp
    }
    const url = documents.at(-1)?.url
    if (!url || page.url() !== url) throw new Refused("Open a fixture page with page.open first.")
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
        return probed(frame, step.selector, () =>
          target.waitFor({ state: step.op === "page.expectAttached" ? "attached" : "detached" }),
        )
      }
      case "page.expectText": {
        const { probe, ...observed } = await probed(
          page.mainFrame(),
          textProbe(step.selector),
          () => expectPageText(page, step),
        )
        // A substring says too little about the text to compare it with another reading.
        return step.contains ? observed : { ...observed, probe }
      }
      case "page.press":
        await pressChord(page.keyboard, step.key)
        return Observation.playwright
      case "page.reload":
        await page.reload()
        return Observation.playwright
      case "page.back": {
        if (documents.length < 2) throw new Refused("There is no earlier page to go back to.")
        if (step.fromCache && !uses.includes("browser"))
          throw new Refused("Declare BrowserTest.Browser to keep Chrome's back/forward cache.")
        documents.pop()
        const cached = await goBack(page)
        if (step.fromCache && !cached)
          throw new Refused("Chrome loaded the page again instead of restoring it from its cache.")
        return { ...Observation.playwright, cached }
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
        let actual = ""
        await observe(async () => {
          actual = await display.clipboard()
          return step.contains ? actual.includes(step.text) : actual === step.text
        })
        return {
          ...Observation.x11,
          ...(clipboard !== undefined && { changed: actual !== clipboard }),
        }
      }
      case "popup.open":
        if (popup) throw new Error("Popup already open")
        await mark(false)
        popup = await openToolbar(page, id)
        popupFaults = pageFaults(popup, id)
        return Observation.cdp
      case "popup.click":
      case "popup.expectText": {
        if (!popup) throw new Error("Popup interaction failed")
        if (step.op === "popup.click") await mark(true)
        if (step.op === "popup.click" && step.command) await settings.mark()
        const result = await interactWithPopup(popup, step, !!display)
        if (step.op === "popup.click" && step.close) {
          await popup[Symbol.asyncDispose]()
          popup = undefined
        }
        return result
      }
      case "popup.fault":
        if (!popup || !popupFaults) throw new Error("Popup unavailable")
        await popupFaults(step)
        return Observation.fixture
      case "popup.expectShortcutSettings":
        return { ...Observation.cdp, ...(await settings.expectOpened()) }
      case "popup.close":
        if (!popup) throw new Error("Popup unavailable")
        await popup[Symbol.asyncDispose]()
        popup = undefined
        return Observation.cdp
      default:
        throw new Error("Expected an installed Chrome scenario")
    }
  }
  const owned = cleanup.move()
  return { step, [Symbol.asyncDispose]: () => owned.disposeAsync() }
}
