import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import * as Binding from "../../src/binding.ts"
import { legacyScript } from "../../src/chrome/script.ts"

const Page = legacyScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
})

test("a void action accepts null and discards the handler's return value", async () => {
  let presses = 0
  const Mark = Page.action(
    "Mark",
    {},
    Effect.gen(function* () {
      return () => Effect.sync(() => ++presses)
    }),
  )
  const endpoint = Mark.endpoint([])
  expect(await Effect.runPromise(endpoint.handle({}))).toMatchObject({ _tag: "Defect" })
  expect(await Effect.runPromise(endpoint.handle(null))).toEqual({ _tag: "Success", value: null })
  expect(presses).toBe(1)
})

test("only valid payloads start setup and concurrent calls share setup, never results", async () => {
  let setups = 0
  const Count = Page.action(
    "Count",
    { payload: Schema.Number, success: Schema.Number },
    Effect.gen(function* () {
      setups++
      yield* Effect.yieldNow
      let total = 0
      return (amount: number) =>
        Effect.sync(() => {
          total += amount
          return total
        })
    }),
  )
  const first = Count.endpoint([])
  expect(await Effect.runPromise(first.handle("2"))).toMatchObject({ _tag: "Defect" })
  expect(setups).toBe(0)
  const replies = await Effect.runPromise(
    Effect.all([first.handle(2), first.handle(2)], { concurrency: 2 }),
  )
  expect(replies).toContainEqual({ _tag: "Success", value: 2 })
  expect(replies).toContainEqual({ _tag: "Success", value: 4 })
  expect(setups).toBe(1)
  expect(await Effect.runPromise(first.handle(2))).toEqual({ _tag: "Success", value: 6 })
  const second = Count.endpoint([])
  expect(await Effect.runPromise(second.handle(2))).toEqual({ _tag: "Success", value: 2 })
  expect(setups).toBe(2)
})

test("an endpoint can only acquire bindings in its own plan", async () => {
  let reads = 0
  const selection = Binding.define("selection", { run: () => Effect.sync(() => ++reads) })
  const Read = Page.action(
    "Read",
    { success: Schema.Number },
    Effect.gen(function* () {
      const read = yield* selection
      return () => read()
    }),
  )
  const allowed = Read.endpoint(["selection"])
  const denied = Read.endpoint([])
  expect(await Effect.runPromise(allowed.handle(null))).toEqual({ _tag: "Success", value: 1 })
  expect(await Effect.runPromise(denied.handle(null))).toMatchObject({ _tag: "Defect" })
  expect(reads).toBe(1)
})

class MissingSection extends Schema.TaggedError<MissingSection>()("MissingSection", {
  index: Schema.NumberFromString,
}) {}

test("the handler uses decoded input and the caller gets encoded successes and typed errors", async () => {
  const Next = Page.action(
    "Next",
    { payload: Schema.NumberFromString, success: Schema.NumberFromString, error: MissingSection },
    Effect.succeed((index: number) =>
      index < 3 ? Effect.succeed(index + 1) : Effect.fail(new MissingSection({ index })),
    ),
  )
  const endpoint = Next.endpoint([])
  expect(await Effect.runPromise(endpoint.handle("2"))).toEqual({ _tag: "Success", value: "3" })
  expect(await Effect.runPromise(endpoint.handle("3"))).toEqual({
    _tag: "Failure",
    error: { _tag: "MissingSection", index: "3" },
  })
})

test("an invalid success or error becomes a defect instead of crossing the wire", async () => {
  const positive = Schema.Number.check(Schema.isGreaterThan(0))
  const Read = Page.action(
    "Read",
    { payload: Schema.Boolean, success: positive, error: positive },
    Effect.succeed((ok: boolean) => (ok ? Effect.succeed(0) : Effect.fail(-1))),
  )
  const endpoint = Read.endpoint([])
  expect(await Effect.runPromise(endpoint.handle(true))).toMatchObject({ _tag: "Defect" })
  expect(await Effect.runPromise(endpoint.handle(false))).toMatchObject({ _tag: "Defect" })
})

test("unexpected handler defects do not expose private page data", async () => {
  const Read = Page.action(
    "Read",
    {},
    Effect.succeed(() => Effect.die(new Error("private page text"))),
  )
  const reply = await Effect.runPromise(Read.endpoint([]).handle(null))
  expect(reply._tag).toBe("Defect")
  expect(JSON.stringify(reply)).not.toContain("private page text")
})
