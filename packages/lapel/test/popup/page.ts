import { Effect, Schema } from "effect"
import * as Action from "../../src/action.ts"
import * as Chrome from "../../src/chrome/index.ts"

import { Page, Read } from "./contracts.ts"

const Flag = Chrome.Storage("flag", { version: 1, schema: Schema.Boolean })

export const Local = Page.action(
  "Local",
  {
    payload: Schema.NumberFromString,
    success: Schema.NumberFromString,
    error: Schema.NumberFromString,
  },
  Effect.gen(function* () {
    yield* Flag.read
    let calls = 0
    return (index) =>
      Effect.gen(function* () {
        document.title = "private handler only"
        if (index < 0) return yield* Effect.fail(index)
        return index + ++calls
      })
  }),
)

export const ReadPage = Read.implement(
  Effect.gen(function* () {
    const local = yield* Action.local(Local)
    return (index) => local(index)
  }),
)
