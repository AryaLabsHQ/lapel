import { Action } from "@lapeljs/core"
import * as Test from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema } from "effect"

const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./panel.ts" })
const Worker = Chrome.Worker("Counter", {
  entry: "./worker.ts",
  actions: {
    Get: Action.make({ from: [Panel], success: Schema.Number }),
    Set: Action.make({
      from: [Panel],
      payload: Schema.NumberFromString,
      success: Schema.Boolean,
      error: Schema.String,
    }),
  },
})

Effect.gen(function* () {
  const worker = yield* Test.worker(Worker, {
    Get: () => Effect.succeed(1),
    Set: (value) => (value > 0 ? Effect.succeed(true) : Effect.fail("invalid")),
  })
  const value: number = yield* worker.call(Worker.Get)
  const ok: boolean = yield* worker.call(Worker.Set, value)
  yield* worker.expectCalls(Worker.Get, ok ? 1 : 0)
  // @ts-expect-error Only declared actions can have a handler.
  yield* Test.worker(Worker, { Missing: () => Effect.void })
  // @ts-expect-error Get requires a number as its success value.
  yield* Test.worker(Worker, { Get: () => Effect.succeed("one") })
  // @ts-expect-error Set failures are strings.
  yield* Test.worker(Worker, { Set: () => Effect.fail(0) })
  // @ts-expect-error A handler receives a decoded number.
  yield* Test.worker(Worker, { Set: (input: string) => Effect.succeed(!!input) })
  // @ts-expect-error No value was supplied to Set.
  yield* worker.call(Worker.Set)
  // @ts-expect-error The request type is number, not its wire representation.
  yield* worker.call(Worker.Set, "3")
  // @ts-expect-error Get accepts no payload.
  yield* worker.call(Worker.Get, "extra")
  // @ts-expect-error Individual handler replies have the same type as the contract.
  Test.action(Worker.Get, () => Effect.succeed("one"))
})
// @ts-expect-error Worker calls never inject code.
Test.action(Worker.Get, { transportFailure: "inject" })
