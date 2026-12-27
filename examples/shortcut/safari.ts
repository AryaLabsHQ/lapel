import { Extension } from "lapel"
import * as Safari from "lapel/safari"
import { Shortcut } from "./extension.ts"

export default Extension.make(
  "Shortcut",
  { name: "Lapel Shortcut", version: "1.0.0", targets: [Safari.Target()] },
  Shortcut,
)
