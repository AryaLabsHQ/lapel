import * as Activation from "@lapeljs/core/chrome/activation"
import { Effect } from "effect"
import { count } from "./mark.ts"

export default Activation.make(({ start }) =>
  Effect.sync(() => {
    count("detected")
    if (/^(application|text)\/.*json/i.test(document.contentType)) start()
  }),
)
