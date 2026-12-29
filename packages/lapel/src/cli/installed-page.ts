import type { BrowserContext, CDPSession, Frame } from "playwright"
import { fixtureDocument } from "../testing/fixture-protocol.ts"
import { type BrowserStep, type Installation, isFixturePage, Refused } from "../testing/protocol.ts"
import { documentFrame, expectPageText, goBack, textProbe } from "./browser-chrome.ts"
import type { StepObservation } from "./browser-driver.ts"
import { pressChord } from "./chrome-controls.ts"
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

// An authored fixture can make same-origin requests in response to a
// click. Other origins are blocked, including in newly opened tabs.
const policy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; form-action 'none'; base-uri 'none'"

/** The document Chrome shows before any script runs. Other types have no known one. */
function inertDocument(document: DocumentStep) {
  if ("html" in document) return document.html
  const type = document.contentType.split(";")[0]?.trim().toLowerCase()
  if (type === "text/html") return document.body
  if (type === "application/json" || type === "text/plain" || type?.endsWith("+json"))
    return '<pre></pre><div class="json-formatter-container"></div>'
}

// Only this tab's main frame can reach the page's own response table.
// Requests from subframes never fall back to the extension worker routes.
export async function installedPage(
  context: BrowserContext,
  pkg: InstalledPackage,
  installation: Installation,
  online: () => boolean | undefined = () => undefined,
  cache = false,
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
  let time: number | undefined
  let served = false
  // Earlier documents that page.navigate replaced. Going back returns to the last one.
  const earlier: {
    readonly document: DocumentStep
    readonly url: string
    readonly history: readonly HistoryEntry[]
    readonly time: number | undefined
  }[] = []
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
      if (served || request.url() !== history.at(-1)?.url.split("#")[0]) return route.abort()
      served = true
      return route.fulfill(fixtureDocument(document, policy))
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
        if (document && url) earlier.push({ document, url, history: [...history], time })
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
        time = step.time
        await using _clock =
          time === undefined ? undefined : await page.addInitScript(fixtureTime, time)
        const response = await page.goto(url)
        if (step.fragment) {
          if ((await page.evaluate(() => location.href)) !== original)
            throw new Error("Unexpected document URL")
          await expectActive()
        }
        if (!served || response?.status() !== fixtureDocument(step, policy).status)
          throw new Error("Fixture document unavailable")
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
          time = step.time
          return Observation.fixture
        case "page.press":
          await pressChord(page.keyboard, step.key)
          return Observation.playwright
        case "page.reload": {
          served = false
          expected++
          await using _clock =
            time === undefined ? undefined : await page.addInitScript(fixtureTime, time)
          await page.reload()
          if (!served) throw new Error("Fixture document unavailable")
          pristine = true
          return Observation.playwright
        }
        case "page.back": {
          const previous = earlier.at(-1)
          if (!previous) throw new Refused("There is no earlier page to go back to.")
          if (step.fromCache && !cache)
            throw new Refused("Declare BrowserTest.Browser to keep Chrome's back/forward cache.")
          earlier.pop()
          served = false
          expected++
          document = previous.document
          url = previous.url
          time = previous.time
          history.splice(0, history.length, ...previous.history)
          requests.clear()
          await using _clock =
            time === undefined ? undefined : await page.addInitScript(fixtureTime, time)
          const cached = await goBack(page)
          if (cached === served) throw new Error("Fixture document unavailable")
          // The cached document needed no request, and may make its declared ones again.
          served = true
          // A restored document may already hold what an earlier input changed.
          pristine = !cached
          if (step.fromCache && !cached)
            throw new Refused(
              "Chrome loaded the page again instead of restoring it from its cache.",
            )
          return { ...Observation.playwright, cached }
        }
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
      async function probed(frame: Frame, key: string, check: () => Promise<void>) {
        const documentProbes = probes.get(frame) ?? new Map<string, number>()
        probes.set(frame, documentProbes)
        await check()
        if (probes.get(frame) !== documentProbes) throw new Error("Fixture frame changed")
        const probe = documentProbes.get(key) ?? ++sequence
        documentProbes.set(key, probe)
        return { ...Observation.playwright, probe }
      }
      if (step.op === "page.expectText") {
        const { probe, ...observed } = await probed(
          page.mainFrame(),
          textProbe(step.selector),
          () => expectPageText(page, step),
        )
        return step.contains ? observed : { ...observed, probe }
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
      const observed = await probed(frame, step.selector, () =>
        target.waitFor({ state: step.op === "page.expectAttached" ? "attached" : "detached" }),
      )
      if (step.op !== "page.expectAttached") return observed
      // Compare against the inert fixture, without executing its scripts.
      // A subframe selector or a Playwright-only pseudo-class has no reliable
      // baseline in this document. Its assertion can pass without earning credit.
      const html = document && inertDocument(document)
      const changed =
        frame === page.mainFrame() &&
        html !== undefined &&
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
          { html, selector: step.selector },
        ))
      return { ...observed, changed }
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
