import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"

export const Previous = Chrome.Worker("Previous", {
  entry: "./previous-worker.ts",
  permissions: { storage: "Keep pending items" },
})
export default Previous.implement(Effect.void)
