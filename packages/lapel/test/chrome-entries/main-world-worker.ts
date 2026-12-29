import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { Probe } from "./main-world-probe.ts"

export const Refused = Chrome.Worker("Refused", {
  entry: import.meta.url,
  actions: { Visit: Action.make({ from: [Probe] }) },
})

export default Refused.implement({ actions: { Visit: { uses: {}, run: () => Effect.void } } })
