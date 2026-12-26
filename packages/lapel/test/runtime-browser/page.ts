import { Effect } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { Action } from "../../src/index.ts"
import { Page, Read } from "./contract.ts"

export const ReadPage = Read.implement(
  Effect.succeed(() => Effect.sync(() => `${document.title}:${getSelection()}`)),
)

export const CopyPage = Page.action(
  "Copy",
  { error: Chrome.ClipboardError },
  Effect.gen(function* () {
    const read = yield* Action.local(ReadPage)
    const copy = yield* Chrome.Clipboard.write
    return () => Effect.flatMap(read(), copy)
  }),
)
