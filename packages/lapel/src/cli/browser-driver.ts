import type { BrowserContext } from "playwright"
import type { TargetName } from "../target.ts"
import type { BrowserStep } from "../testing/protocol.ts"
import type { ToolbarFixture } from "../testing.ts"
import { chromeScenario } from "./browser-chrome.ts"
import type { NativeDisplay } from "./chrome-native.ts"
import { launchBrowser } from "./dev/browser.ts"
import { Diagnostic, type TestRef } from "./protocol.ts"
import type { Catalog } from "./report.ts"
import { runFixture } from "./test-chrome.ts"

export type StepObservation =
  | { readonly mode: "native"; readonly mechanism: "x11" }
  | {
      readonly mode: "browser"
      readonly mechanism: "playwright" | "cdp" | "webdriver" | "bidi"
      readonly probe?: number
      readonly changed?: boolean
    }
  | { readonly mode: "fixture"; readonly mechanism: "fixture" }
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
  ): Promise<{ passed: boolean; stale: boolean; attempts: number }>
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
  const hasInstallation = selected.some((test) => test.installation)
  const ordinary = selected.some(
    (test) =>
      !test.installation &&
      (test.layer === "browser" || test.layer === "chrome" || test.layer === "toolbar"),
  )
  if (hasInstallation && selected.every((test) => test.installation)) {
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
    let extensionId: string | undefined
    if (!hasInstallation || ordinary) {
      const session = await browser.newBrowserCDPSession()
      const { id } = await session.send("Extensions.loadUnpacked", { path: unpacked })
      const { extensions } = await session.send("Extensions.getExtensions")
      if (!extensions.some((extension) => extension.enabled && extension.id === id))
        throw new Error("Extension not enabled")
      await session.detach()
      extensionId = id
    }
    function installedId() {
      if (!extensionId) throw new Error("No extension in the shared profile")
      return extensionId
    }
    return {
      target,
      version: browser.version(),
      native: !!display,
      runFixture: (fixture, revision) => runFixture(profile, installedId(), fixture, revision),
      async scenario(test, nodes) {
        if (!test?.installation) return chromeScenario(profile, installedId(), display, menus)
        const { installedScenario } = await import("./installed-scenario.ts")
        if (!nodes) throw new Error("Expected an installed resource catalog")
        return installedScenario(unpacked, test, test.installation, nodes, browser.version())
      },
      [Symbol.asyncDispose]: close,
    }
  } catch (cause) {
    await close()
    throw cause
  }
}
