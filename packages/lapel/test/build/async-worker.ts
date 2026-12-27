import { Effect } from "effect"
import * as Chrome from "lapel/chrome"

export const Delayed = Chrome.Worker("Delayed", { entry: import.meta.url })
await Promise.resolve()
export default Delayed.implement(Effect.void)
