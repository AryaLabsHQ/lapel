import { Effect } from "effect"
import { Background } from "./resources.ts"

let visits = 0

export default Background.implement({
  actions: { Visit: { uses: {}, run: () => Effect.sync(() => ++visits) } },
})
