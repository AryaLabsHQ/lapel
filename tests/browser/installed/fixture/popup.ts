/// <reference types="chrome" />
import { Effect, Stream } from "effect"
import { Panel } from "./resources.ts"

export default Panel.mount((root) =>
  Effect.gen(function* () {
    const button = document.createElement("button")
    button.textContent = "Pending items"
    root.replaceChildren(button)
    yield* Stream.fromEventListener(button, "click").pipe(
      Stream.runForEach(() =>
        Effect.promise(() => chrome.storage.local.set({ queueViewed: true })),
      ),
      Effect.forkScoped(),
    )
  }),
)
