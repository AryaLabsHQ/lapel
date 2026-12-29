import type { BrowserContext } from "playwright"
import type { BrowserSession, ScenarioDriver } from "./browser-driver.ts"
import { observeChromeRuntime } from "./chrome-runtime.ts"
import { type BrowserError, BrowserFailure } from "./failure.ts"

export async function observeChromeErrors(context: BrowserContext, started = Date.now()) {
  // Runtime.enable replays old entries when attaching to a running dev profile.
  // The extension ID may arrive after the first worker event during installation.
  let since: number | undefined = started
  const startup = new Map<string, BrowserError>()
  let origin: string | undefined
  let first: BrowserError | undefined
  const session = await observeChromeRuntime(context, {
    error(world, error, time) {
      if (since === undefined || time < since) return
      if (!origin) {
        if (!startup.has(world)) startup.set(world, error)
      } else if (world === origin) first ??= error
    },
  })
  function finish() {
    since = undefined
    first = undefined
  }
  function check() {
    if (first) throw new BrowserFailure({ category: "browser", browserError: first })
  }
  return {
    loaded(id: string) {
      origin = `chrome-extension://${id}`
      first = startup.get(origin)
      startup.clear()
    },
    guard(driver: ScenarioDriver): ScenarioDriver {
      since ??= Date.now()
      let failed = false
      return {
        async step(input) {
          try {
            check()
            const result = await driver.step(input)
            check()
            return result
          } catch (error) {
            failed = true
            check()
            throw error
          }
        },
        async [Symbol.asyncDispose]() {
          try {
            await driver[Symbol.asyncDispose]()
            if (!failed) check()
          } finally {
            finish()
          }
        },
      }
    },
    async fixture(run: () => ReturnType<BrowserSession["runFixture"]>) {
      since ??= Date.now()
      try {
        check()
        const result = await run()
        return first ? { ...result, passed: false, browserError: first } : result
      } catch (error) {
        check()
        throw error
      } finally {
        finish()
      }
    },
    [Symbol.asyncDispose]: () => session.detach(),
  }
}
