import { Schema } from "effect"
import type { ToolbarFixture } from "../testing.ts"

type Fixture = typeof ToolbarFixture.Type
// This function runs in the actual toolbar popup. Only fixed operations are
// exposed, with selectors and expected values passed as JSON data.
async function interact({ click, expect }: Omit<Fixture, "html">, revision: string | null) {
  const deadline = performance.now() + 4000
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20))
  let attempts = 0
  let clicked = false
  navigator.clipboard.writeText = async () => {
    attempts++
  }
  while (performance.now() < deadline) {
    const button = document.querySelector(click)
    if (
      document.readyState === "complete" &&
      button instanceof HTMLElement &&
      !button.matches(':disabled, [aria-disabled="true"]') &&
      button.checkVisibility()
    ) {
      if (revision !== null && Reflect.get(window, "__LAPEL_DEV_REVISION__") !== revision) {
        return { passed: false, attempts, stale: true }
      }
      button.click()
      clicked = true
      break
    }
    await pause()
  }
  while (clicked && performance.now() < deadline) {
    const target = document.querySelector(expect.selector)
    if (target?.checkVisibility() && target.textContent?.includes(expect.text)) {
      return {
        passed: expect.clipboardAttempts === undefined || expect.clipboardAttempts === attempts,
        attempts,
        stale: false,
      }
    }
    await pause()
  }
  return { passed: false, attempts, stale: false }
}

const Result = Schema.Struct({
  passed: Schema.Boolean,
  attempts: Schema.Int,
  stale: Schema.Boolean,
})

export async function exercisePopup(
  fixture: Fixture,
  revision: string | null,
  evaluate: (expression: string) => Promise<unknown>,
) {
  const { click, expect } = fixture
  const expression = `(${interact})(${JSON.stringify({ click, expect })},${JSON.stringify(revision)})`
  return Schema.decodeUnknownSync(Result)(await evaluate(expression))
}
