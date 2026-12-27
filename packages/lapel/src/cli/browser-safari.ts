import type { BrowserSession } from "./browser-driver.ts"
import { Diagnostic } from "./protocol.ts"
import { openSafari } from "./safari/extension.ts"
import { safariFixture, safariNativeSetup } from "./safari/fixture.ts"
import type { launchSafari } from "./safari/launch.ts"

export async function safariSession(
  unpacked: string,
  launch?: typeof launchSafari,
): Promise<BrowserSession> {
  const extension = await openSafari(launch)
  try {
    await extension.install(unpacked)
    return {
      target: "safari",
      version: extension.safari.version,
      native: false,
      runFixture: safariFixture,
      async scenario() {
        throw new Diagnostic({
          code: "LAPEL_NATIVE_UNAVAILABLE",
          phase: "test",
          target: "safari",
          status: "blocked",
          message: "SafariDriver cannot trigger extension actions.",
          next: safariNativeSetup,
        })
      },
      [Symbol.asyncDispose]: () => extension[Symbol.asyncDispose](),
    }
  } catch (cause) {
    await extension[Symbol.asyncDispose]()
    throw cause
  }
}
