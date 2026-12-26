import { Schema } from "effect"
import type { BrowserContext, CDPSession } from "playwright"
import type { ChromeFixture } from "../testing.ts"

type Fixture = typeof ChromeFixture.Type
export const clipboard =
  process.platform === "linux" && process.env.LAPEL_TEST_SYSTEM_CLIPBOARD === "1"
    ? "system"
    : "fixture"

// This function runs in the actual toolbar popup. Only fixed operations are
// exposed, with selectors and expected values passed as JSON data.
async function interact(
  { click, expect }: Omit<Fixture, "html">,
  system: boolean,
  revision: string | null,
) {
  const deadline = performance.now() + 4000
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20))
  let attempts = 0
  const write = navigator.clipboard.writeText.bind(navigator.clipboard)
  navigator.clipboard.writeText = async (text) => {
    attempts++
    if (system) await write(text)
  }
  while (performance.now() < deadline) {
    const button = document.querySelector(click)
    if (
      document.readyState === "complete" &&
      button instanceof HTMLElement &&
      !button.matches(':disabled, [aria-disabled="true"]') &&
      button.checkVisibility()
    ) {
      if (revision !== null && Reflect.get(globalThis, "__LAPEL_DEV_REVISION__") !== revision) {
        return { passed: false, attempts, stale: true }
      }
      button.click()
      break
    }
    await pause()
  }
  while (performance.now() < deadline) {
    const target = document.querySelector(expect.selector)
    if (target?.checkVisibility() && target.textContent?.includes(expect.text)) {
      return {
        passed: expect.clipboardAttempts === undefined || expect.clipboardAttempts === attempts,
        attempts,
        stale: false,
      }
    }
    await pause()
  }
  return { passed: false, attempts, stale: false }
}

const Result = Schema.Struct({
  passed: Schema.Boolean,
  attempts: Schema.Int,
  stale: Schema.Boolean,
})
async function popup(
  cdp: CDPSession,
  url: string,
  fixture: Fixture,
  revision: string | null,
  before: Set<string>,
) {
  const until = Date.now() + 3000
  while (Date.now() < until) {
    const { targetInfos } = await cdp.send("Target.getTargets")
    const target = targetInfos.find((t) => t.url === url && !before.has(t.targetId))
    if (!target) {
      await Bun.sleep(20)
      continue
    }
    // Chrome toolbar bubbles are CDP targets but are not Playwright pages.
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId })
    const result = Promise.withResolvers<unknown>()
    const receive = (event: { sessionId: string; message: string }) => {
      if (event.sessionId !== sessionId) return
      const reply = JSON.parse(event.message)
      if (reply.id === 1) result.resolve(reply.result?.result?.value)
    }
    const timer = setTimeout(() => result.resolve(null), 6000)
    cdp.on("Target.receivedMessageFromTarget", receive)
    try {
      const { click, expect } = fixture
      const expression = `(${interact})(${JSON.stringify({ click, expect })}, ${clipboard === "system"}, ${JSON.stringify(revision)})`
      await cdp.send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, returnByValue: true, awaitPromise: true, userGesture: true },
        }),
      })
      return Schema.decodeUnknownSync(Result)(await result.promise)
    } finally {
      clearTimeout(timer)
      cdp.off("Target.receivedMessageFromTarget", receive)
      await cdp.send("Target.closeTarget", { targetId: target.targetId })
    }
  }
  throw new Error("Popup unavailable")
}

export async function runFixture(
  context: BrowserContext,
  id: string,
  fixture: Fixture,
  revision: string | null,
) {
  await using page = await context.newPage()
  const origin = `chrome-extension://${id}`
  // This extension document has access to storage without running popup setup.
  await page.goto(`${origin}/manifest.json`)
  await page.evaluate(async () => {
    if (chrome.storage) {
      await chrome.storage.local.clear()
      await chrome.storage.sync.clear()
      await chrome.storage.session.clear()
    }
  })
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
  await page.bringToFront()
  const cdp = await context.newCDPSession(page)
  const { targetInfos } = await cdp.send("Target.getTargets", { filter: [{ type: "tab" }] })
  const tab = targetInfos.find((t) => t.url === url)
  if (!tab) throw new Error("Fixture tab unavailable")
  const before = new Set((await cdp.send("Target.getTargets")).targetInfos.map((t) => t.targetId))
  const browser = context.browser()
  if (!browser) throw new Error("Browser unavailable")
  const session = await browser.newBrowserCDPSession()
  try {
    await session.send("Extensions.triggerAction", { id, targetId: tab.targetId })
  } finally {
    await session.detach()
  }
  return await popup(cdp, `${origin}/popup.html`, fixture, revision, before)
}
