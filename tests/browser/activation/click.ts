import * as Activation from "@lapeljs/core/chrome/activation"
import { Effect } from "effect"

export interface Clicks {
  /** Receive the clicks that arrived while the reader was loading, then every later one. */
  readonly follow: (next: (label: string) => void) => void
}

export default Activation.make<Clicks>(({ active, start }) =>
  Effect.gen(function* () {
    const marks = document.documentElement.dataset
    const waiting: string[] = []
    let handler = (label: string) => {
      waiting.push(label)
    }
    const controller = new AbortController()
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        controller.abort()
        marks.clicks = "released"
      }),
    )
    marks.clicks = "listening"
    window.addEventListener(
      "click",
      (event) => {
        if (!event.isTrusted || !active() || !(event.target instanceof HTMLButtonElement)) return
        handler(event.target.id)
        start({
          follow: (next) => {
            handler = next
            for (const label of waiting.splice(0)) next(label)
          },
        })
      },
      { capture: true, signal: controller.signal },
    )
  }),
)
