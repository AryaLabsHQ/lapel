import { Extension } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { NewTab, Popup } from "./resources.ts"

export default Extension.at(
  Extension.make(
    "Durable",
    { name: "Durable", version: "1", targets: [Chrome.Target()] },
    Effect.all([NewTab, Popup]),
  ),
  import.meta.url,
)
