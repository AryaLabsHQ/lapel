import type { ToolbarFixture } from "../../testing.ts"
import { Diagnostic } from "../protocol.ts"
import { exercisePopup } from "../test-fixture.ts"
import type { Firefox } from "./launch.ts"
import { controls, openPage } from "./native.ts"

export function missingDisplay() {
  return new Diagnostic({
    code: "LAPEL_FIREFOX_DISPLAY",
    phase: "test",
    target: "firefox",
    message: "Firefox toolbar automation requires the disposable Linux runner.",
    next: "Run bun run test:firefox in the Lapel workspace.",
  })
}

export async function firefoxFixture(
  firefox: Firefox,
  id: string,
  fixture: typeof ToolbarFixture.Type,
  revision: string | null,
) {
  if (!firefox.display) throw missingDisplay()
  const ui = await controls(firefox, id)
  await ui.clearStorage()
  await using _page = await openPage(firefox, fixture.html)
  try {
    await ui.openPopup()
    return await exercisePopup(fixture, revision, (expression) => ui.popup(expression))
  } finally {
    if (await ui.hasPopup()) await ui.closePopup()
  }
}
