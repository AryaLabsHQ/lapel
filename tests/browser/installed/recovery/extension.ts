import { Extension } from "@lapeljs/core"
import { Effect } from "effect"
import { Notes, Panel } from "./resources.ts"

export default Extension.make(
  "Notebook",
  { name: "Recovering notebook", version: "1" },
  Effect.gen(function* () {
    yield* Notes
    yield* Panel
  }),
)
