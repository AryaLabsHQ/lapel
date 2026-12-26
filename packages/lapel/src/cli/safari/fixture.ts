import { Diagnostic } from "../protocol.ts"

export const safariNativeSetup =
  "Check the interaction by hand in a disposable Mac environment. Run the story, scene or play layer for UI feedback. See docs/dev.md#safari."

// A WebDriver page can imitate a popup, including its revision and test result.
// Never run the popup helper or intercept the clipboard in a page context.
export async function safariFixture(): Promise<never> {
  throw new Diagnostic({
    code: "LAPEL_SAFARI_TOOLBAR",
    status: "blocked",
    phase: "test",
    target: "safari",
    message: "SafariDriver cannot identify or control the extension's toolbar popup.",
    next: safariNativeSetup,
  })
}
