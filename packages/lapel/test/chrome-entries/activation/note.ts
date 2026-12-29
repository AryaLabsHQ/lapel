import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { automatic } from "../resources.ts"
import Start from "./start.ts"

export const Note = Chrome.ContentScript("Note", {
  ...automatic,
  entry: "./activation/note.ts",
  activation: { entry: "./activation/start.ts", load: "inline" },
})

export default Note.implement({
  uses: { title: Chrome.activated(Start) },
  run: ({ title }) =>
    Effect.sync(() => {
      document.body.textContent = title
    }),
})
