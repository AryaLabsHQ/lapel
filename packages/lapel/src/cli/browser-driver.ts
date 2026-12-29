import type { BrowserContext } from "playwright"
import type { TargetName } from "../target.ts"
import type { BrowserStep } from "../testing/protocol.ts"
import type { ToolbarFixture } from "../testing.ts"
import { chromeScenario } from "./browser-chrome.ts"
import { observeChromeErrors } from "./browser-errors.ts"
import type { NativeDisplay } from "./chrome-native.ts"
import { launchBrowser } from "./dev/browser.ts"
import { type BrowserError, duringSession } from "./failure.ts"
import { Diagnostic, type TestRef } from "./protocol.ts"
import type { Catalog } from "./report.ts"
import { runFixture } from "./test-chrome.ts"
import { visualBudget } from "./visual.ts"
import type { VisualReceipt } from "./visual-protocol.ts"

/**
 * `changed` reports a clipboard text, stored value or browser page that satisfies the check
 * now and did not just before the latest input. A driver that did not look leaves it out.
 * `closed` means the driver closed the page in the task that handled the click, and that
 * nothing the page did after that task could be saved. Only its closing handlers still could.
 * The driver controls this close. It says nothing about how fast Chrome closes a page itself.
 */
export type StepObservation =
  | { readonly mode: "native"; readonly mechanism: "x11"; readonly changed?: boolean }
  | {
      readonly mode: "browser"
      readonly mechanism: "playwright" | "cdp" | "webdriver" | "bidi"
      readonly probe?: number
      readonly changed?: boolean
      readonly visual?: VisualReceipt
      /** Chrome restored the page from its back/forward cache. */
      readonly cached?: boolean
      readonly closed?: "same-task"
    }
  | { readonly mode: "fixture"; readonly mechanism: "fixture"; readonly closed?: "same-task" }
  | { readonly mode: "blocked" }

export interface ScenarioDriver extends AsyncDisposable {
  /** DOM checks return a probe identifying this selector on this document. */
  step(input: BrowserStep): Promise<StepObservation>
}

export interface BrowserSession extends AsyncDisposable {
  readonly target: TargetName
  readonly version: string
  readonly native: boolean
  scenario(test?: TestRef, nodes?: typeof Catalog.Type.nodes): Promise<ScenarioDriver>
  runFixture(
    fixture: typeof ToolbarFixture.Type,
    revision: string | null,
  ): Promise<{ passed: boolean; stale: boolean; attempts: number; browserError?: BrowserError }>
}

export type Menus = typeof Catalog.Type.menus

export function toolbarUnavailable(
  browser: Pick<BrowserSession, "target" | "native">,
  layer: string,
) {
  return (
    layer === "toolbar" &&
    (browser.target === "safari" || (browser.target === "firefox" && !browser.native))
  )
}

export function needsNative(test: TestRef) {
  return (
    test.layer === "browser" &&
    !!test.uses?.some(
      (service) => service === "keyboard" || service === "menu" || service === "clipboard",
    )
  )
}

// An extension can stall its own renderer. Playwright does not time out
// evaluate() or every CDP cleanup operation. Discard the shared profile on
// timeout, so late work cannot interfere with subsequent browser assertions.
export function guardChromeProfile(close: () => Promise<void>, limit = 12_000) {
  let available = true
  return async function shared<A>(run: () => PromiseLike<A>): Promise<A> {
    if (!available) throw new Error("Shared Chrome profile unavailable")
    const deadline = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      available = false
      deadline.reject(new Error("Shared Chrome operation timed out"))
    }, limit)
    try {
      return await Promise.race([run(), deadline.promise])
    } finally {
      clearTimeout(timer)
      if (!available) await close()
    }
  }
}

/** A case that quits its browser cannot share it. */
const ownsProfile = (test: TestRef) => !!test.uses?.includes("browser")

export function usesSharedProfile(selected: readonly TestRef[]) {
  if (!selected.some((test) => test.installation || ownsProfile(test))) return true
  return selected.some(
    (test) =>
      !test.installation &&
      !ownsProfile(test) &&
      (test.layer === "browser" || test.layer === "chrome" || test.layer === "toolbar"),
  )
}

// Install the exact files extracted from the archive. Browser-specific APIs
// and the input capability stay on this side of the test process boundary.
export async function openBrowser(
  target: TargetName,
  unpacked: string,
  native: boolean,
  menus: Menus,
  selected: readonly TestRef[] = [],
): Promise<BrowserSession> {
  // A focused installed run must stop before launching Chrome on the host.
  // For mixed suites the installed driver checks isolation independently.
  if (selected.length && selected.every((test) => test.installation)) {
    const { requireOffline } = await import("./installed-scenario.ts")
    requireOffline(target)
  }
  if (target === "safari") {
    const { safariSession } = await import("./browser-safari.ts")
    return safariSession(unpacked)
  }
  if (target === "firefox") {
    const { firefoxSession } = await import("./browser-firefox.ts")
    return firefoxSession(unpacked, menus)
  }
  let display: NativeDisplay | undefined
  let context: BrowserContext | undefined
  async function close() {
    try {
      await context?.close()
    } finally {
      await display?.[Symbol.asyncDispose]()
    }
  }
  try {
    if (native && process.platform === "linux") {
      const { openNative } = await import("./chrome-native.ts")
      // Headless is sufficient for installation and non-native scenarios.
      // A missing private display must never enable native operations.
      display = await openNative().catch(() => undefined)
    }
    const profile = await launchBrowser(!display, display?.env).catch(() => {
      throw new Diagnostic({
        code: "LAPEL_DRIVER_UNAVAILABLE",
        phase: "chrome",
        message: "Could not start isolated Chromium.",
        next: "Install Chromium with bunx playwright install chromium and check the browser sandbox.",
      })
    })
    context = profile
    // New windows skip page-level routing on their first request. Keep even
    // target=_blank fixtures offline, with only the fixture routes opting in.
    await profile.route(/^https?:/, (route) => route.abort())
    const browser = profile.browser()
    if (!browser) throw new Error("Chrome closed")
    // Installed-only cases load both packages in their own isolated profile.
    // Never run their worker in the shared profile just to read Chrome's version.
    let installed:
      { id: string; errors: Awaited<ReturnType<typeof observeChromeErrors>> } | undefined
    if (usesSharedProfile(selected)) {
      const errors = await observeChromeErrors(profile)
      const session = await browser.newBrowserCDPSession()
      const { id } = await session.send("Extensions.loadUnpacked", { path: unpacked })
      const { extensions } = await session.send("Extensions.getExtensions")
      if (!extensions.some((extension) => extension.enabled && extension.id === id))
        throw new Error("Extension not enabled")
      await session.detach()
      errors.loaded(id)
      installed = { id, errors }
    }
    function extension() {
      if (!installed) throw new Error("No extension in the shared profile")
      return installed
    }
    const version = browser.version()
    const shared = guardChromeProfile(() => profile.close())
    // Installed cases use separate profiles but contribute to one runner reply.
    const budget = visualBudget()
    return {
      target,
      version,
      native: !!display,
      runFixture: (fixture, revision) =>
        shared(() => {
          const { id, errors } = extension()
          return runFixture(profile, id, fixture, revision, errors)
        }),
      async scenario(test, nodes) {
        if (test && !test.installation && ownsProfile(test)) {
          const { ownedScenario } = await import("./chrome-profile.ts")
          // Without a private display, native cases are blocked before they get here.
          return ownedScenario(unpacked, menus, test.uses, !!display && needsNative(test))
        }
        if (!test?.installation) {
          const { id, errors } = extension()
          const driver = errors.guard(
            await duringSession("Chrome could not open the scenario's page.", () =>
              shared(() => chromeScenario(profile, id, display, menus, { uses: test?.uses })),
            ),
          )
          return {
            step: (step) => shared(() => driver.step(step)),
            [Symbol.asyncDispose]: () => shared(() => driver[Symbol.asyncDispose]()),
          }
        }
        const { installedScenario } = await import("./installed-scenario.ts")
        if (!nodes) throw new Error("Expected an installed resource catalog")
        return installedScenario(unpacked, test, test.installation, nodes, version, budget)
      },
      [Symbol.asyncDispose]: close,
    }
  } catch (cause) {
    await close()
    throw cause
  }
}
