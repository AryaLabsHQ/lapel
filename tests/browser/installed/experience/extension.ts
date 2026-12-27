import { Extension } from "@lapeljs/core"
import { Effect } from "effect"
import { Panel } from "./popup.ts"
import { Reader } from "./reader.ts"

export default Extension.make(
  "Notebook",
  { name: "Notebook", version: "1" },
  Effect.gen(function* () {
    yield* Panel
    yield* Reader
  }),
)
