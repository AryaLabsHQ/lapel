import { Extension } from "@lapeljs/core"
import { Effect } from "effect"
import { Editor, Outline, Panel } from "./resources.ts"

export default Extension.make(
  "Benchmark",
  { name: "Benchmark", version: "1" },
  Effect.gen(function* () {
    yield* Editor
    yield* Panel
    yield* Outline
  }),
)
