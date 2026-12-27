import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"

export const Delayed = Chrome.Worker("Delayed", { entry: import.meta.url })
await Promise.resolve()
export default Delayed.implement(Effect.void)
