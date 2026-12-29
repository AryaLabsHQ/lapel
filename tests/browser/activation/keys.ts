import * as Activation from "@lapeljs/core/chrome/activation"
import { Effect } from "effect"

export interface Keys {
  readonly follow: (next: (event: KeyboardEvent) => void) => void
}

export default Activation.make<Keys>(({ active, start }) =>
  Effect.gen(function* () {
    let handler: ((event: KeyboardEvent) => void) | undefined
    const controller = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
    const onKey = (event: KeyboardEvent) => {
      if (!event.isTrusted || !active()) return
      if (event.type === "keydown" && event.altKey)
        start({
          follow: (next) => {
            handler = next
          },
        })
      // An inline load has run the full script by now, so it sees the key that started it.
      handler?.(event)
    }
    for (const type of ["keydown", "keyup"] as const)
      window.addEventListener(type, onKey, { capture: true, signal: controller.signal })
  }),
)
