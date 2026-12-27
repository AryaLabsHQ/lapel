import { Effect, Stream } from "effect"
import { Capture, Reader } from "./resources.ts"

export default Reader.implement({
  uses: { add: Capture.Add },
  run: ({ add }) =>
    Effect.gen(function* () {
      const button = document.querySelector("#collect")
      if (button) {
        yield* Stream.fromEventListener<Event>(button, "click").pipe(
          Stream.filter((event) => event.isTrusted),
          Stream.runForEach(() => add("clicked-item")),
          Effect.forkScoped(),
        )
      }
      document.documentElement.dataset.collector = "ready"
    }),
})
