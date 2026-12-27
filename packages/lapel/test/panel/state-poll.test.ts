import { expect, test } from "bun:test"
import * as Test from "@lapeljs/core/browser/testing"
import { Effect, Fiber, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Query } from "effect/ui"
import { Html } from "effect/ui/html"
import { Bindings } from "../../src/binding.ts"
import { M } from "./state-popup.ts"
import { Panel, Worker } from "./state-resources.ts"

const poll = {
  initial: 2000,
  max: 8000,
  healthy: (value: number) => {
    if (value === 13) throw new Error("sensitive worker response")
    return true
  },
}
const Local = Panel.query("Local", Worker.Get, { poll })
const Remote = Panel.query("Remote", Worker.Get, { poll: { ...poll, offline: "pause" } })
const component = Html.component({
  name: "Polling",
  message: M,
  model: Schema.String,
  queries: {
    local: { query: Local, args: () => ({}) },
    remote: { query: Remote, args: () => ({}) },
  },
}).make({
  init: () => "ready",
  update: ($) => $.model,
  view: (h) =>
    h.p(
      [h.queries.local, h.queries.remote]
        .map((result) => (result._tag === "Success" ? result.value : result._tag))
        .join("/"),
    ),
})
const implementation = Panel.implement({
  component,
  commands: Panel.commands(M, {}, { queries: [Local, Remote], onDefect: () => M.Refresh() }),
})

const sleeps = TestClock.testClockWith((clock) =>
  Effect.sync(() => clock.stateUnsafe().sleeps.length),
)

test("local polls respect visibility and lifecycle while network polls wait for connectivity", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const visible = Query.makeSignal()
        let subscriptions = 0
        const visibility: Query.Signal = {
          get: visible.get,
          subscribe: (listener) => {
            subscriptions++
            const unsubscribe = visible.subscribe(listener)
            return () => {
              subscriptions--
              unsubscribe()
            }
          },
        }
        const online = Query.makeSignal(false)
        let calls = 0
        let current = 1
        const read = () =>
          Effect.sync(() => {
            calls++
            return current
          })
        const services = Layer.merge(implementation.layer, Query.layer()).pipe(
          Layer.provide(
            Layer.succeed(Bindings, {
              mode: "live",
              host: "popup",
              allowed: new Set(["Worker/Counter/Get"]),
              overrides: new Map([[Worker.Get, read]]),
            }),
          ),
        )
        yield* Effect.scoped(
          Effect.gen(function* () {
            const local = yield* Effect.forkScoped(Stream.runDrain(Local.changes({})))
            const remote = yield* Effect.forkScoped(Stream.runDrain(Remote.changes({})))
            yield* TestClock.adjust(0)
            expect(calls).toBe(2)
            current = 2
            yield* TestClock.adjust(2000)
            expect(yield* Local.peek({})).toMatchObject({ _tag: "Success", value: 2 })
            expect(yield* Remote.peek({})).toMatchObject({ _tag: "Success", value: 1 })
            expect(calls).toBe(3)
            visible.set(false)
            yield* TestClock.adjust(10000)
            expect(calls).toBe(3)
            visible.set(true)
            yield* TestClock.adjust(0)
            expect(calls).toBe(4)
            online.set(true)
            yield* TestClock.adjust(0)
            expect(yield* Remote.peek({})).toMatchObject({ _tag: "Success", value: 2 })
            expect(calls).toBe(5)
            const pending = yield* sleeps
            for (let i = 0; i < 6; i++) {
              yield* TestClock.adjust(200)
              yield* Local.invalidate()
              yield* TestClock.adjust(0)
              expect(yield* sleeps).toBe(pending)
            }
            expect(calls).toBe(11)
            yield* Fiber.interrupt(local)
            yield* Fiber.interrupt(remote)
            yield* TestClock.adjust(10000)
            expect(calls).toBe(11)
            yield* Effect.forkScoped(Stream.runDrain(Local.changes({})))
            yield* TestClock.adjust(0)
            expect(calls).toBe(12)
            visible.set(false)
            const initial = subscriptions
            yield* TestClock.adjust(2000)
            expect(subscriptions).toBe(initial + 1)
          }).pipe(
            Effect.provide(services),
            Effect.provideService(Query.Visibility, visibility),
            Effect.provideService(Query.Connectivity, online),
          ),
        )
        expect(subscriptions).toBe(0)
        visible.set(true)
        expect(yield* sleeps).toBe(0)
        yield* TestClock.adjust(10000)
        expect(calls).toBe(12)
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  ))

test("a throwing health check keeps the worker result and backs off both polling policies", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let value = 13
        const worker = yield* Test.worker(Worker, { Get: () => Effect.succeed(value) })
        const { play } = yield* Test.popup(implementation, { bindings: [worker] })
        expect(play.root.text()).toBe("13/13")
        expect(JSON.stringify(play.root.log())).not.toContain("sensitive worker response")
        value = 1
        yield* TestClock.adjust(3999)
        yield* worker.expectCalls(Worker.Get, 2)
        yield* TestClock.adjust(1)
        expect(play.root.text()).toBe("1/1")
        yield* worker.expectCalls(Worker.Get, 4)
        yield* TestClock.adjust(2000)
        yield* worker.expectCalls(Worker.Get, 6)
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  ))
