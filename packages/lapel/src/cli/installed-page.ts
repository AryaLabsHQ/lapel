import type { BrowserContext, CDPSession, Frame } from "playwright"
import { type BrowserStep, type Installation, isFixturePage } from "../testing/protocol.ts"
import { documentFrame } from "./browser-chrome.ts"
import type { StepObservation } from "./browser-driver.ts"
import {
  changeHistory,
  decoyPage,
  fixturePermissions,
  fixtureTime,
  type HistoryEntry,
} from "./fixture-document.ts"
import { respond } from "./fixture-network.ts"
import type { InstalledPackage } from "./installed-package.ts"
import * as Observation from "./observations.ts"
import { scriptObserver } from "./script-observer.ts"

type PageStep = Exclude<Extract<BrowserStep, { op: `page.${string}` }>, { op: "page.control" }>
type DocumentStep = Extract<PageStep, { op: "page.open" | "page.navigate" }>

// Only this tab's main frame can reach the page's own response table.
// Requests from subframes never fall back to the extension worker routes.
export async function installedPage(
  context: BrowserContext,
  pkg: InstalledPackage,
  installation: Installation,
  online: () => boolean | undefined = () => undefined,
) {
  const manifest = `chrome-extension://${pkg.id}/manifest.json`
  const shared = context.pages().find((tab) => tab.url() === manifest)
  const tabs = shared ?? (await context.newPage())
  if (!shared) await tabs.goto(manifest)
  const page = await context.newPage()
  const history: HistoryEntry[] = []
  const permission = fixturePermissions(page, installation)
  let decoy: Awaited<ReturnType<typeof decoyPage>> | undefined
  let pristine = false
  const requests = new Map<string, number>()

  async function expectActive() {
    const tabUrl = history.at(-1)?.tabUrl
    if (
      !tabUrl ||
      !(await tabs.evaluate(async (url) => {
        const active = (await chrome.tabs.query({ lastFocusedWindow: true })).filter(
          (tab) => tab.url === url,
        )
        return active.length === 1 && active[0]?.active
      }, tabUrl))
    )
      throw new Error("Unexpected active fixture tab")
  }

  const observer = pkg.previous ? undefined : await scriptObserver(page, pkg.id, pkg.root)
  const probes = new Map<Frame, Map<string, number>>()
  let sequence = 0
  let url: string | undefined
  let changes = 0
  let expected = 0
  let document: DocumentStep | undefined
  let served = false
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) changes++
    probes.delete(frame)
  })
  page.on("framedetached", (frame) => probes.delete(frame))
  await page.route(/^https?:/, async (route) => {
    const request = route.request()
    if (
      !document ||
      request.method() !== "GET" ||
      request.serviceWorker() ||
      request.frame() !== page.mainFrame()
    )
      return route.abort()
    if (request.isNavigationRequest()) {
      if (served || request.url() !== history[0]?.url) return route.abort()
      served = true
      return route.fulfill({
        body: document.html,
        contentType: "text/html",
        headers: {
          // An authored fixture can make same-origin requests in response to a
          // click. Other origins are blocked, including in newly opened tabs.
          "content-security-policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; form-action 'none'; base-uri 'none'",
        },
      })
    }
    const response = document.responses?.find(
      (fixture) => new URL(fixture.url).href === request.url(),
    )
    if (!served || !response || !["fetch", "xhr"].includes(request.resourceType()))
      return route.abort()
    requests.set(request.url(), (requests.get(request.url()) ?? 0) + 1)
    return online() === false ? route.abort("internetdisconnected") : respond(route, response)
  })

  function check() {
    if (page.isClosed() || changes !== expected || (url && page.url() !== url))
      throw new Error("Installed fixture navigated unexpectedly")
  }
  let sessions: CDPSession[] | undefined
  return {
    check,
    // A loopback-only container reports navigator.onLine as false. Override each
    // renderer. The extension's tab shares its process with the worker and popup,
    // so its override also reaches them and a restarted worker.
    async connection(online: boolean) {
      if (!sessions) {
        sessions = [await context.newCDPSession(tabs), await context.newCDPSession(page)]
        for (const session of sessions) await session.send("Network.enable")
      }
      // A closing popup can drop the override just after it was applied. Accept
      // the state only once it has held, and apply it again otherwise.
      for (let attempt = 0; attempt < 10; attempt++) {
        for (const session of sessions)
          await session.send("Network.overrideNetworkState", {
            offline: !online,
            // Without a nonzero condition Chrome restores the container's state.
            // This setting changes navigator only and adds no delay to requests.
            latency: online ? 1 : 0,
            downloadThroughput: -1,
            uploadThroughput: -1,
          })
        await Bun.sleep(50)
        const states = await Promise.all(
          [tabs, page].map((tab) => tab.evaluate(() => navigator.onLine)),
        )
        if (states.every((state) => state === online)) return
      }
      throw new Error("Browser connection state did not change")
    },
    active() {
      check()
      if (!url) throw new Error("Expected a fixture document")
      return page
    },
    async step(step: PageStep): Promise<StepObservation> {
      if (step.op === "page.open" || step.op === "page.navigate") {
        if (!step.url || !isFixturePage(step, installation) || (step.op === "page.open") === !!url)
          throw new Error("Invalid installed fixture")
        const original = new URL(step.url).href
        // Chrome can keep the existing document when only a text directive
        // changes. Reject before applying viewport, clock or trigger changes.
        if (step.fragment && original === url?.split("#")[0])
          throw new Error("A text directive requires a different document URL")
        if (step.decoy) {
          if (decoy || step.op !== "page.open" || new URL(step.decoy.url).href === original)
            throw new Error("Invalid decoy tab")
          decoy = await decoyPage(context, step.decoy)
        }
        requests.clear()
        pristine = true
        document = step
        served = false
        expected++
        if (step.viewport) await page.setViewportSize(step.viewport)
        if (step.media) await page.emulateMedia(step.media)
        await page.bringToFront()
        await pkg.beforeTrigger()
        // Chrome keeps a text directive on the tab but hides it from location.href.
        // On Back, Playwright also reports the document URL without that directive.
        url = original + (step.fragment ?? "")
        history.splice(0, history.length, { url: original, tabUrl: url })
        await using _clock =
          step.time === undefined ? undefined : await page.addInitScript(fixtureTime, step.time)
        const response = await page.goto(url)
        if (step.fragment) {
          if ((await page.evaluate(() => location.href)) !== original)
            throw new Error("Unexpected document URL")
          await expectActive()
        }
        if (!served || !response?.ok()) throw new Error("Fixture document unavailable")
        return Observation.fixture
      }
      if (!url) throw new Error("Expected a fixture document")
      switch (step.op) {
        case "page.permission":
          await permission(step.permission)
          return Observation.fixture
        case "page.expectActive":
          await expectActive()
          await decoy?.check()
          return Observation.playwright
        case "page.history":
          expected++
          url = await changeHistory(page, history, step)
          pristine = false
          return Observation.fixture
        case "page.viewport":
          await page.setViewportSize(step.viewport)
          return Observation.fixture
        case "page.media":
          await page.emulateMedia(step.media)
          return Observation.fixture
        case "page.time":
          await page.evaluate(fixtureTime, step.time)
          return Observation.fixture
        case "page.fetch": {
          const target = new URL(step.url).href
          const response = document?.responses?.find((route) => new URL(route.url).href === target)
          if (!response) throw new Error("Unknown fixture route")
          const before = requests.get(target)
          const status = await page.evaluate(async (url) => {
            try {
              const result = await fetch(url, { redirect: "error" })
              await result.arrayBuffer()
              return result.status
            } catch {
              return 0
            }
          }, target)
          if (
            requests.get(target) === before ||
            status !== (response.unavailable || online() === false ? 0 : (response.status ?? 200))
          )
            throw new Error("Unexpected fixture response")
          return Observation.fixture
        }
      }
      if (step.op === "page.expectScript" || step.op === "page.expectAction") {
        if (!observer) throw new Error("Expected the current package")
        if (step.op === "page.expectScript") await observer.expectScript(step.script)
        else await observer.expectAction(step)
        return Observation.cdp
      }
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
      const documentProbes = probes.get(frame) ?? new Map<string, number>()
      probes.set(frame, documentProbes)
      await target.waitFor({
        state: step.op === "page.expectAttached" ? "attached" : "detached",
      })
      if (probes.get(frame) !== documentProbes) throw new Error("Fixture frame changed")
      const probe = documentProbes.get(step.selector) ?? ++sequence
      documentProbes.set(step.selector, probe)
      if (step.op !== "page.expectAttached") return { ...Observation.playwright, probe }
      // Compare against the inert fixture, without executing its scripts.
      // A subframe selector or a Playwright-only pseudo-class has no reliable
      // baseline in this document. Its assertion can pass without earning credit.
      const changed =
        frame === page.mainFrame() &&
        !!document &&
        pristine &&
        (await page.evaluate(
          ({ html, selector }) => {
            try {
              // querySelector silently drops unsupported branches in :is() and
              // :where(). Check every branch before trusting a missing match.
              // The outer :is() also accepts comma-separated selector lists.
              if (!CSS.supports(`selector(:is(${selector}))`)) return false
              const fixture = new DOMParser().parseFromString(html, "text/html")
              // Playwright can match across open shadow roots. DOMParser leaves
              // their contents inside inert templates, so absence is inconclusive.
              return (
                !fixture.querySelector("template[shadowrootmode]") &&
                !fixture.querySelector(selector)
              )
            } catch {
              return false
            }
          },
          { html: document.html, selector: step.selector },
        ))
      return { ...Observation.playwright, probe, changed }
    },
    async [Symbol.asyncDispose]() {
      try {
        await observer?.[Symbol.asyncDispose]()
      } finally {
        await page.close()
        await decoy?.close()
        if (!shared) await tabs.close()
      }
    },
  }
}
