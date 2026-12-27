import type { BrowserContext, CDPSession, Page } from "playwright"
import type { BrowserStep, Installation } from "../testing/protocol.ts"

export interface HistoryEntry {
  readonly url: string
  readonly tabUrl: string
}

type HistoryStep = Extract<BrowserStep, { op: "page.history" }>

// A Playwright Clock belongs to the whole context, including extension documents.
// Pin Date only in this page's main world. Keep timers and performance.now real.
export function fixtureTime(time: number) {
  if (window.top !== window) return
  window.Date = new Proxy(Date, {
    apply: (NativeDate) => new NativeDate(time).toString(),
    construct: (NativeDate, args, target) =>
      Reflect.construct(NativeDate, args.length ? args : [time], target),
    get: (NativeDate, key) => (key === "now" ? () => time : Reflect.get(NativeDate, key)),
  })
}

// Back may traverse only entries added during the current fixture, never the
// preceding document. Check its destination before dispatch, as for hash.
export async function changeHistory(page: Page, entries: HistoryEntry[], step: HistoryStep) {
  const from = entries.at(-1)?.url
  const to = new URL(step.url)
  if (
    !from ||
    to.origin !== new URL(from).origin ||
    from === to.href ||
    (step.kind === "back" && entries.at(-2)?.url !== to.href) ||
    (step.kind === "hash" && (!to.hash || from.split("#")[0] !== to.href.split("#")[0]))
  )
    throw new Error("Invalid fixture navigation")

  const valid = await page.evaluate(
    async ({ from, to, kind, append }) => {
      if (location.href !== from) return false
      const target = append && document.querySelector(append.selector)
      if (append && !target) return false
      const events: string[] = []
      const observe = (event: Event) => {
        if (event.isTrusted) events.push(event.type, location.href)
      }
      const nav = window.navigation
      nav.addEventListener("navigate", observe)
      nav.addEventListener("currententrychange", observe)
      try {
        if (kind === "back") await nav.back().finished
        else if (kind === "hash") location.hash = new URL(to).hash
        else history[kind](null, "", to)
        // Keep the old DOM and draw the new content in the pushState task.
        if (target && append) target.insertAdjacentHTML("beforeend", append.html)
        return (
          location.href === to &&
          events.length === 4 &&
          events[0] === "navigate" &&
          events[1] === from &&
          events[2] === "currententrychange" &&
          events[3] === to
        )
      } finally {
        nav.removeEventListener("navigate", observe)
        nav.removeEventListener("currententrychange", observe)
      }
    },
    { ...step, from, to: to.href },
  )
  if (!valid) throw new Error("Fixture navigation did not commit")
  if (step.kind === "back") entries.pop()
  else if (step.kind === "replaceState")
    entries[entries.length - 1] = { url: to.href, tabUrl: to.href }
  else entries.push({ url: to.href, tabUrl: to.href })
  return to.href
}

type Decoy = NonNullable<Extract<BrowserStep, { op: "page.open" }>["decoy"]>
export async function decoyPage(context: BrowserContext, input: Decoy) {
  const page = await context.newPage()
  const url = new URL(input.url).href
  let served = false
  await page.route(/^https?:/, (route) => {
    const request = route.request()
    if (
      served ||
      request.url() !== url ||
      request.method() !== "GET" ||
      !request.isNavigationRequest() ||
      request.frame() !== page.mainFrame()
    )
      return route.abort()
    served = true
    return route.fulfill({
      contentType: "text/html",
      body: input.html,
      headers: {
        "content-security-policy": "default-src 'none'; form-action 'none'; base-uri 'none'",
      },
    })
  })
  const response = await page.goto(url)
  if (!served || !response?.ok() || page.url() !== url) throw new Error("Decoy unavailable")
  let navigated = false
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigated = true
  })
  return {
    close: () => page.close(),
    async check() {
      if (
        page.isClosed() ||
        navigated ||
        page.url() !== url ||
        (input.expectAbsent && (await page.locator(`css=${input.expectAbsent}`).count()))
      )
        throw new Error("Unexpected decoy state")
    },
  }
}

// Only the disposable installed profile's current HTTPS origin can change.
// A page permission does not change the extension's manifest or host grants.
export function fixturePermissions(page: Page, installation: Installation) {
  // Chrome removes these overrides when the CDP client detaches. Keep the
  // session for the life of the fixture tab and let page.close() detach it.
  let session: CDPSession | undefined
  return async (permission: Extract<BrowserStep, { op: "page.permission" }>["permission"]) => {
    const { origin, protocol } = new URL(page.url())
    if (protocol !== "https:" || !installation.origins.includes(origin))
      throw new Error("Permission requires a declared HTTPS document")
    session ??= await page.context().newCDPSession(page)
    await session.send("Browser.setPermission", {
      origin,
      permission: { name: permission.name },
      setting: permission.state,
    })
    const confirmed = await page.evaluate(
      async ({ origin, name, state }) =>
        location.origin === origin && (await navigator.permissions.query({ name })).state === state,
      { origin, ...permission },
    )
    if (!confirmed) throw new Error("Page permission did not change")
  }
}
