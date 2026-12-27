import type { BrowserContext, Frame } from "playwright"
import { type BrowserStep, type Installation, isFixturePage } from "../testing/protocol.ts"
import { documentFrame } from "./browser-chrome.ts"
import type { StepObservation } from "./browser-driver.ts"
import type { InstalledPackage } from "./installed-package.ts"
import * as Observation from "./observations.ts"
import { scriptObserver } from "./script-observer.ts"

type PageStep = Extract<BrowserStep, { op: `page.${string}` }>
type DocumentStep = Extract<PageStep, { op: "page.open" | "page.navigate" }>

// Only this tab can reach these in-memory routes. The whole context, including
// extension workers and windows opened by the document, denies other requests.
export async function installedPage(
  context: BrowserContext,
  pkg: InstalledPackage,
  installation: Installation,
) {
  const page = await context.newPage()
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
      if (served || request.url() !== url) return route.abort()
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
    return route.fulfill({ json: response.json })
  })

  function check() {
    if (page.isClosed() || changes !== expected || (url && page.url() !== url))
      throw new Error("Installed fixture navigated unexpectedly")
  }
  return {
    check,
    active() {
      check()
      if (!url) throw new Error("Expected a fixture document")
      return page
    },
    async step(step: PageStep): Promise<StepObservation> {
      if (step.op === "page.open" || step.op === "page.navigate") {
        if (!step.url || !isFixturePage(step, installation) || (step.op === "page.open") === !!url)
          throw new Error("Invalid installed fixture")
        url = new URL(step.url).href
        document = step
        served = false
        expected++
        await page.bringToFront()
        await pkg.beforeTrigger()
        const response = await page.goto(url)
        if (!served || !response?.ok()) throw new Error("Fixture document unavailable")
        return Observation.fixture
      }
      if (!url) throw new Error("Expected a fixture document")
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
      }
    },
  }
}
