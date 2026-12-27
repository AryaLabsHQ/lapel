import { Extension } from "@lapeljs/core"
import * as Safari from "@lapeljs/core/safari"
import { Shortcut } from "./extension.ts"

export default Extension.make(
  "Shortcut",
  { name: "Lapel Shortcut", version: "1.0.0", targets: [Safari.Target()] },
  Shortcut,
)
