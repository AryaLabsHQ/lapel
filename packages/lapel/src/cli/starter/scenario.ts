import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { shortcut } from "./extension.ts"

const outline = 'html[style*="outline:"][style*="4px"][style*="solid"]'

export default [
  BrowserTest.scenario("OutlinePage", {
    target: shortcut,
    uses: { page: BrowserTest.Page, keyboard: BrowserTest.Keyboard },
    run: ({ page, keyboard }) =>
      Effect.gen(function* () {
        const document = yield* page.open({ html: "<title>Outline test</title><p>Example</p>" })
        yield* document.expectAbsent(outline)
        yield* keyboard.press(shortcut)
        yield* document.expectAttached(outline)
      }),
  }),
]
