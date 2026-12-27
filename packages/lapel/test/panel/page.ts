import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { Page } from "./resources.ts"

export default Page.implement({
  Read: { uses: {}, run: () => Effect.succeed("private page implementation") },
  Unused: {
    uses: { write: Chrome.Clipboard.write },
    run: ({ write }) => write("unused").pipe(Effect.asVoid),
  },
})
