import { Extension } from "@lapeljs/core"
import { Effect } from "effect"
import { readers } from "./readers.ts"
import { Panel, Preferences } from "./resources.ts"

export default Extension.make(
  "Tempo",
  { name: "Tempo", version: "1.0.0" },
  Effect.gen(function* () {
    yield* Preferences
    yield* Panel
    yield* Effect.all(readers)
  }),
)
