import type { TargetName } from "../../target.ts"
import type { BrowserSession } from "../browser-driver.ts"
import { extensionId, openFirefox } from "../firefox/extension.ts"
import { firefoxFixture } from "../firefox/fixture.ts"
import { firefoxTraces } from "../firefox/trace.ts"
import { safariDev } from "../safari/dev.ts"
import { runFixture } from "../test-chrome.ts"
import { collectTraces, type traceBuffer } from "../trace.ts"
import type { launchBrowser } from "./browser.ts"
import { chromeLoader, type Loader } from "./install.ts"

export interface DevSession extends AsyncDisposable {
  readonly loader: Loader
  readonly traces: Pick<ReturnType<typeof traceBuffer>, "last" | "contexts" | "clearRuns"> & {
    loaded?(id: string): void
  }
  readonly closed: Promise<unknown>
  run(
    id: string,
    ...args: Parameters<BrowserSession["runFixture"]>
  ): ReturnType<BrowserSession["runFixture"]>
}

export async function openSession(
  target: TargetName,
  headless: boolean,
  manifest: Uint8Array | undefined,
  nonce: string,
  launch: typeof launchBrowser,
  safari?: DevSession["traces"],
): Promise<DevSession> {
  if (target === "safari") {
    if (!safari || headless) throw new Error("Safari requires a visible development session")
    return safariDev(safari)
  }
  if (target === "firefox") {
    const traces = firefoxTraces(nonce)
    const extension = await openFirefox(extensionId(manifest), headless, true, traces.record)
    return {
      loader: extension,
      traces,
      closed: extension.firefox.closed,
      run: (id, fixture, revision) => firefoxFixture(extension.firefox, id, fixture, revision),
      [Symbol.asyncDispose]: () => extension[Symbol.asyncDispose](),
    }
  }
  const context = await launch(headless)
  try {
    const browser = context.browser()
    if (!browser) throw new Error("Chrome closed during launch")
    return {
      loader: chromeLoader(await browser.newBrowserCDPSession()),
      traces: await collectTraces(context),
      closed: context.waitForEvent("close", { timeout: 0 }),
      run: (id, fixture, revision) => runFixture(context, id, fixture, revision),
      [Symbol.asyncDispose]: () => context.close(),
    }
  } catch (error) {
    await context.close()
    throw error
  }
}
