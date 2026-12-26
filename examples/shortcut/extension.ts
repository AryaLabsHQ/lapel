import { Effect } from "effect"
import { Extension } from "lapel"
import * as Chrome from "lapel/chrome"
import { Mark } from "./page.ts"

export const Shortcut = Chrome.Command(
  "mark-page",
  {
    description: "Mark the current page",
    shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" },
  },
  Mark,
)

export default Extension.make(
  "Shortcut",
  { name: "Lapel Shortcut", version: "1.0.0" },
  Effect.gen(function* () {
    yield* Shortcut
  }),
)
