import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserContext } from "playwright"
import type { BrowserStep } from "../testing/protocol.ts"
import { chromeScenario } from "./browser-chrome.ts"
import { guardChromeProfile, type Menus, type ScenarioDriver } from "./browser-driver.ts"
import { observeChromeErrors } from "./browser-errors.ts"
import { openNative } from "./chrome-native.ts"
import { launchBrowser } from "./dev/browser.ts"
import { duringSession, SessionFailed } from "./failure.ts"
import type { TestRef } from "./protocol.ts"

type Relaunch = Extract<BrowserStep, { op: "browser.restart" | "browser.restore" }>
const isRelaunch = (step: BrowserStep): step is Relaunch =>
  step.op === "browser.restart" || step.op === "browser.restore"

// A clean quit writes the profile to disk, which takes several seconds on a busy machine.
const quitLimit = 25_000

/** Wait until Chrome runs the one extension it was started with. */
export async function loaded(context: BrowserContext, path: string) {
  const browser = context.browser()
  if (!browser) throw new Error("Chrome closed")
  const session = await browser.newBrowserCDPSession()
  try {
    const until = performance.now() + 8000
    do {
      const { extensions } = await session.send("Extensions.getExtensions")
      const [extension] = extensions
      if (extension?.enabled && extension.path === path && extensions.length === 1)
        return extension.id
      await Bun.sleep(20)
    } while (performance.now() < until)
  } finally {
    await session.detach()
  }
  throw new SessionFailed("Chrome did not enable the extension.")
}

/**
 * Run one case in its own profile, which outlives the browser and is deleted with the case.
 * Chrome forgets an unpacked extension when it quits. Loading the same path again gives it
 * the same id and its stored data.
 *
 * Chrome is headless unless the case needs native input. Then every launch uses one private
 * display that only this case has, so its keys can't reach another Chrome's window.
 */
export async function ownedScenario(
  unpacked: string,
  menus: Menus,
  uses: TestRef["uses"],
  native: boolean,
): Promise<ScenarioDriver> {
  await using cleanup = new AsyncDisposableStack()
  // Chrome reports where links lead. The macOS temporary folder is behind one.
  const extension = await realpath(unpacked)
  const directory = await mkdtemp(join(tmpdir(), "lapel-profile-"))
  cleanup.defer(() => rm(directory, { recursive: true, force: true }))
  const display = native
    ? cleanup.use(await duringSession("The private display did not start.", openNative))
    : undefined

  async function launch(step?: Relaunch, expected?: string) {
    const started = Date.now()
    await using resources = new AsyncDisposableStack()
    const context = await duringSession("Chrome did not start.", () =>
      launchBrowser(!display, display?.env, {
        directory,
        extension,
        restore: step?.op === "browser.restore",
        cache: true,
      }),
    )
    let open = true
    async function quit() {
      open = false
      await context.close()
    }
    resources.defer(async () => {
      if (open) await quit()
    })
    await context.route(/^https?:/, (route) => route.abort())
    const guard = guardChromeProfile(quit)
    const guardQuit = guardChromeProfile(quit, quitLimit)
    const errors = await observeChromeErrors(context, started)
    const id = await duringSession("Chrome did not enable the extension.", () =>
      guard(() => loaded(context, extension)),
    )
    if (expected !== undefined && id !== expected)
      throw new SessionFailed("The extension's ID changed after the restart.")
    errors.loaded(id)
    const driver = errors.guard(
      await duringSession(
        step?.op === "browser.restore"
          ? "Chrome did not bring back the open new tabs."
          : "Chrome could not open the scenario's page.",
        () =>
          guard(() =>
            chromeScenario(context, id, display, menus, {
              uses,
              quit,
              restarted: !!step,
              ...(step?.op === "browser.restore" && { tokens: step.tokens }),
            }),
          ),
      ),
    )
    // Quitting already ended everything the driver held.
    resources.defer(async () => {
      if (open) await guard(() => driver[Symbol.asyncDispose]())
    })
    const owned = resources.move()
    return {
      id,
      step: (input: BrowserStep) =>
        (isRelaunch(input) ? guardQuit : guard)(() => driver.step(input)),
      [Symbol.asyncDispose]: () => owned.disposeAsync(),
    }
  }

  let current: Awaited<ReturnType<typeof launch>> | undefined = await launch()
  cleanup.defer(async () => current?.[Symbol.asyncDispose]())
  const owned = cleanup.move()
  return {
    async step(step) {
      if (!current) throw new Error("Chrome did not start again")
      const { id, step: run } = current
      if (!isRelaunch(step)) return run(step)
      const result = await duringSession("Chrome did not quit.", () => run(step))
      current = undefined
      current = await launch(step, id)
      return result
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  }
}
