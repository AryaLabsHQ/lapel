import type { BrowserSession, Menus } from "./browser-driver.ts"
import { openFirefox, readId } from "./firefox/extension.ts"
import { firefoxFixture, missingDisplay } from "./firefox/fixture.ts"
import { scenario } from "./firefox/native.ts"

export async function firefoxSession(unpacked: string, menus: Menus): Promise<BrowserSession> {
  const id = readId(unpacked)
  const extension = await openFirefox(id, true, true)
  try {
    await extension.install(unpacked)
    const { firefox } = extension
    return {
      target: "firefox",
      version: firefox.version,
      native: !!firefox.display,
      runFixture: (fixture, revision) => firefoxFixture(firefox, id, fixture, revision),
      async scenario(test) {
        if (!firefox.display) throw missingDisplay()
        return scenario(firefox, id, menus, test?.uses)
      },
      [Symbol.asyncDispose]: () => extension[Symbol.asyncDispose](),
    }
  } catch (cause) {
    await extension[Symbol.asyncDispose]()
    throw cause
  }
}
