import * as Activation from "@lapeljs/core/chrome/activation"
import { Effect } from "effect"
import { count } from "./mark.ts"

export default Activation.make(({ close, start }) =>
  Effect.gen(function* () {
    count("detected")
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        document.documentElement.dataset.viewer = "closed"
      }),
    )
    if (/^(application|text)\/.*json/i.test(document.contentType)) start()
    else close()
  }),
)
