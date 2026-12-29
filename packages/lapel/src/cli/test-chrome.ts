import type { BrowserContext, CDPSession, Page } from "playwright"
import type { Control } from "../testing/controls.ts"
import type { ToolbarFixture } from "../testing.ts"
import { observeChromeErrors } from "./browser-errors.ts"
import { type ChromeTarget, witnessPage } from "./chrome-target.ts"
import { exercisePopup } from "./test-fixture.ts"

type Fixture = typeof ToolbarFixture.Type
type Preview = Extract<Control, { kind: "preview" }>
type ToolbarTarget = { targetId: string; send: CDPSession["send"] }

function withoutDirective(url: string) {
  const hash = url.indexOf("#")
  if (hash < 0) return url
  const directive = url.indexOf(":~:", hash)
  if (directive < 0) return url
  return url.slice(0, directive === hash + 1 ? hash : directive)
}

export const clipboard = "fixture"

// Headless Chromium defaults to an 800x600 display, and a narrow fixture
// may also shrink the enclosing window. Chrome clamps toolbar bubbles to
// the available desktop space, even when the page emulates a larger viewport.
// Leave both the fixture viewport and the popup's own sizing rules alone.
async function prepareDesktop(browser: CDPSession, page: CDPSession) {
  if (!(await browser.send("Browser.getVersion")).userAgent.includes("HeadlessChrome")) return
  const { screenInfos } = await browser.send("Emulation.getScreenInfos")
  const primary = screenInfos.find((screen) => screen.isPrimary)
  if (!primary) throw new Error("Headless display unavailable")
  const width = Math.max(1280, primary.width)
  const height = Math.max(900, primary.height)
  if (primary.width !== width || primary.height !== height)
    await browser.send("Emulation.updateScreen", { screenId: primary.id, width, height })
  const { targetInfo } = await page.send("Target.getTargetInfo")
  const { windowId } = await browser.send("Browser.getWindowForTarget", {
    targetId: targetInfo.targetId,
  })
  await browser.send("Browser.setWindowBounds", {
    windowId,
    bounds: { left: 0, top: 0, width: 1280, height: 900 },
  })
}

/** A page can route by fragment while it loads. */
const withoutFragment = (url: string) => url.split("#")[0]

/** Another framework's build can keep its popup at a path other than Lapel's. */
export async function openToolbar(page: Page, id: string, popup = "popup.html") {
  const context = page.context()
  const address = withoutFragment(new URL(popup, `chrome-extension://${id}/`).href)
  const url = page.url()
  await page.bringToFront()
  const cdp = await context.newCDPSession(page)
  try {
    const { targetInfos } = await cdp.send("Target.getTargets", { filter: [{ type: "tab" }] })
    // Chrome can strip the fragment directive from the document URL.
    const tabs = targetInfos.filter((t) => withoutDirective(t.url) === withoutDirective(url))
    const tab = tabs[0]
    if (!tab || tabs.length !== 1) throw new Error("Expected one fixture tab")
    const before = new Set((await cdp.send("Target.getTargets")).targetInfos.map((t) => t.targetId))
    const browser = context.browser()
    if (!browser) throw new Error("Browser unavailable")
    const session = await browser.newBrowserCDPSession()
    try {
      await prepareDesktop(session, cdp)
      await session.send("Extensions.triggerAction", { id, targetId: tab.targetId })
    } finally {
      await session.detach()
    }
    const until = Date.now() + 3000
    while (Date.now() < until) {
      const { targetInfos } = await cdp.send("Target.getTargets")
      const target = targetInfos.find(
        (t) => withoutFragment(t.url) === address && !before.has(t.targetId),
      )
      if (!target) {
        await Bun.sleep(20)
        continue
      }
      // Chrome toolbar bubbles are CDP targets but are not Playwright pages.
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId })
      const native = toolbarCommands(cdp, sessionId, target.targetId)
      try {
        await waitForDocument(native, target.url)
      } catch (error) {
        await cdp.send("Target.closeTarget", { targetId: target.targetId })
        throw error
      }
      let preview: ToolbarTarget | undefined
      const send: CDPSession["send"] = (method, params) => (preview?.send ?? native)(method, params)
      async function endPreview() {
        if (!preview) throw new Error("No active popup preview")
        await cdp.send("Target.closeTarget", { targetId: preview.targetId })
        preview = undefined
      }
      const gone = async () =>
        !(await cdp.send("Target.getTargets")).targetInfos.some(
          (t) => t.targetId === target.targetId,
        )
      const receive: ChromeTarget["receive"] = async (name, report) => {
        cdp.on("Target.receivedMessageFromTarget", (event) => {
          if (event.sessionId !== sessionId) return
          const { method, params } = JSON.parse(event.message)
          if (method === "Runtime.bindingCalled" && params.name === name) report(params.payload)
        })
        await native("Runtime.enable")
        await native("Runtime.addBinding", { name })
      }
      return {
        send,
        receive,
        gone,
        witness: () => witnessPage(context, `chrome-extension://${id}`),
        endPreview,
        async preview(options: Preview) {
          if (preview) throw new Error("End the active preview first")
          const owner = await browser.newBrowserCDPSession()
          try {
            preview = await openPreview(owner, cdp, target.url, options)
          } finally {
            await owner.detach()
          }
        },
        async evaluate(expression: string): Promise<unknown> {
          const reply = await send("Runtime.evaluate", {
            expression,
            returnByValue: true,
            awaitPromise: true,
            userGesture: true,
          })
          if (reply.exceptionDetails) throw new Error("Toolbar evaluation failed")
          return reply.result.value
        },
        async [Symbol.asyncDispose]() {
          try {
            if (preview) await endPreview()
            if (!(await gone()))
              await cdp
                .send("Target.closeTarget", { targetId: target.targetId })
                .catch((error: Error) => {
                  // A popup that closed itself can vanish between the listing and this request.
                  if (!error.message.includes("No target with given id")) throw error
                })
          } finally {
            await cdp.detach()
          }
        },
      }
    }
    throw new Error("Popup unavailable")
  } catch (error) {
    await cdp.detach()
    throw error
  }
}

// A toolbar bubble cannot be resized. A separate background document
// preserves both the source tab selection and the live toolbar's state.
async function openPreview(
  owner: CDPSession,
  cdp: CDPSession,
  url: string,
  options: Preview,
): Promise<ToolbarTarget> {
  const { targetId } = await owner.send("Target.createTarget", {
    url: "about:blank",
    background: true,
  })
  try {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId })
    const send = toolbarCommands(cdp, sessionId)
    await send("Emulation.setDeviceMetricsOverride", {
      width: options.width,
      height: options.height,
      mobile: false,
      deviceScaleFactor: options.zoom ?? 1,
    })
    await send("Emulation.setEmulatedMedia", {
      features: [
        { name: "forced-colors", value: options.forcedColors ? "active" : "none" },
        {
          name: "prefers-reduced-motion",
          value: options.reducedMotion ? "reduce" : "no-preference",
        },
      ],
    })

    const response = await send("Page.navigate", { url })
    if (response.errorText) throw new Error("Preview navigation failed")
    await waitForDocument(send, url, options)
    return { targetId, send }
  } catch (error) {
    await owner.send("Target.closeTarget", { targetId })
    throw error
  }
}

async function waitForDocument(send: CDPSession["send"], url: string, options?: Preview) {
  const expression = `location.href.split("#")[0] === ${JSON.stringify(withoutFragment(url))} && document.readyState === "complete"`
  const viewport = options
    ? ` && innerWidth === ${options.width} && innerHeight === ${options.height}
    && Math.abs(devicePixelRatio - ${options.zoom ?? 1}) < 0.001
    && matchMedia("(forced-colors: active)").matches === ${!!options.forcedColors}
    && matchMedia("(prefers-reduced-motion: reduce)").matches === ${!!options.reducedMotion}`
    : ""
  const deadline = performance.now() + 4000
  do {
    const { result } = await send("Runtime.evaluate", { expression: expression + viewport })
    if (result.value === true) return
    await Bun.sleep(30)
  } while (performance.now() < deadline)
  throw new Error(
    options
      ? "Popup preview did not match requested viewport and media"
      : "Popup did not finish loading",
  )
}

export class ToolbarClosed extends Error {
  constructor(readonly dispatched: boolean) {
    super("Toolbar closed")
  }
}

// Forward only replies from this target. Do not surface browser error details
// here, since evaluated data and typed text may include fixture credentials.
export function toolbarCommands(
  cdp: CDPSession,
  sessionId: string,
  nativeTargetId?: string,
): CDPSession["send"] {
  let sequence = 0
  return async (method, params) => {
    const id = ++sequence
    const pending = Promise.withResolvers<string | null>()
    const receive = (event: { sessionId: string; message: string }) => {
      if (event.sessionId === sessionId && JSON.parse(event.message).id === id)
        pending.resolve(event.message)
    }
    const detached = (event: { sessionId: string }) => {
      if (event.sessionId === sessionId) pending.resolve(null)
    }
    const timer = setTimeout(() => pending.resolve(""), 6000)
    cdp.on("Target.receivedMessageFromTarget", receive)
    cdp.on("Target.detachedFromTarget", detached)
    try {
      let dispatched = false
      try {
        await cdp.send("Target.sendMessageToTarget", {
          sessionId,
          message: JSON.stringify({ id, method, params }),
        })
        dispatched = true
      } catch (error) {
        // Chrome may have detached between two input events, before the
        // listener was installed. The missing session alone proves nothing.
        if (!(error instanceof Error && error.message.endsWith("No session with given id")))
          throw error
        pending.resolve(null)
      }
      const message = await pending.promise
      if (message === null) {
        if (
          nativeTargetId &&
          !(await cdp.send("Target.getTargets")).targetInfos.some(
            (t) => t.targetId === nativeTargetId,
          )
        )
          throw new ToolbarClosed(dispatched)
        throw new Error(`Toolbar ${method} detached`)
      }
      if (!message) throw new Error(`Toolbar ${method} timed out`)
      const reply = JSON.parse(message)
      if (reply.error || !reply.result) throw new Error(`Toolbar ${method} failed`)
      return reply.result
    } finally {
      clearTimeout(timer)
      cdp.off("Target.receivedMessageFromTarget", receive)
      cdp.off("Target.detachedFromTarget", detached)
    }
  }
}

export async function resetStorage(page: Page, id: string) {
  const origin = `chrome-extension://${id}`
  // This extension document has access to storage without running popup setup.
  await page.goto(`${origin}/manifest.json`)
  await page.evaluate(async () => {
    localStorage.clear()
    if (chrome.storage) {
      await chrome.storage.local.clear()
      await chrome.storage.sync.clear()
      await chrome.storage.session.clear()
    }
  })
}
export async function runFixture(
  context: BrowserContext,
  id: string,
  fixture: Fixture,
  revision: string | null,
  observer?: Awaited<ReturnType<typeof observeChromeErrors>>,
) {
  if (observer) return observer.fixture(() => exercise(context, id, fixture, revision))
  await using errors = await observeChromeErrors(context)
  errors.loaded(id)
  return await errors.fixture(() => exercise(context, id, fixture, revision))
}

async function exercise(
  context: BrowserContext,
  id: string,
  fixture: Fixture,
  revision: string | null,
) {
  await using page = await context.newPage()
  await resetStorage(page, id)
  const url = `https://${crypto.randomUUID()}.fixture.test/page`
  await page.route("**/*", (route) =>
    route.request().url() === url
      ? route.fulfill({
          contentType: "text/html",
          headers: { "content-security-policy": "default-src 'none'" },
          body: fixture.html,
        })
      : route.abort(),
  )
  await page.goto(url)
  await using panel = await openToolbar(page, id)
  return await exercisePopup(fixture, revision, panel.evaluate)
}
