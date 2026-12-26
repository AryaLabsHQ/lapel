import { Effect } from "effect"
import * as Action from "../../src/action.ts"
import type * as Chrome from "../../src/chrome/index.ts"
import { client as legacyclient } from "../../src/chrome/popup.ts"

import { Read } from "./contracts.ts"
import { Local } from "./page.ts"

Effect.gen(function* () {
  const read = yield* legacyclient(Read)
  const local = yield* Action.local(Local)
  const remote: Effect.Effect<number, number | Chrome.TransportError | Chrome.ActionDefect> =
    read(1)
  const direct: Effect.Effect<number, number> = local(2)
  // @ts-expect-error Decoded input is numeric, although the wire schema is a string.
  read("1")
  // @ts-expect-error Local and remote input types must match.
  local("2")
  // @ts-expect-error A remote call can fail even when action errors are handled.
  const invalid: Effect.Effect<number, number> = remote
  return [remote, direct, invalid]
})

// @ts-expect-error A contract can only be implemented with its declared output type.
Read.implement(Effect.succeed(() => Effect.succeed("wrong")))
