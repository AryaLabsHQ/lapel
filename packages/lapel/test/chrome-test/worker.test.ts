import { expect, test } from "bun:test"
import { Action } from "@lapeljs/core"
import * as Test from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./panel.ts" })
const Reader = Chrome.ContentScript("Reader", {
  entry: "./reader.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://fixture.test/read/*"],
  runAt: "document_idle",
})
const positive = Schema.NumberFromString.check(Schema.isGreaterThan(0))
class Refused extends Schema.TaggedError<Refused>()("Refused", { amount: positive }) {}
const actions = {
  Get: Action.make({ from: [Panel], success: positive }),
  Set: Action.make({ from: [Panel], payload: positive, success: positive, error: Refused }),
  Read: Action.make({ from: [Reader], success: Schema.String }),
}
const Worker = Chrome.Worker("Counter", { entry: "./worker.ts", actions })
const M = UiSchema.TaggedEnum({ Click: {}, Result: { text: Schema.String } })
function app(panel: typeof Panel) {
  const commands = panel.commands(
    M,
    {
      Next: {
        uses: { get: Worker.Get, set: Worker.Set },
        run: ({ get, set }) =>
          get().pipe(
            Effect.flatMap((value) => set(value + 1)),
            Effect.match({
              onSuccess: (value) => M.Result({ text: String(value) }),
              onFailure: (error) =>
                M.Result({ text: error._tag === "TransportError" ? error.stage : error._tag }),
            }),
          ),
      },
    },
    { onDefect: () => M.Result({ text: "Defect" }) },
  )
  const component = Html.component({ name: "Counter", model: Schema.String, message: M }).make({
    init: () => "Ready",
    update: { Click: ($) => $.run(commands.Next.make()), Result: (_, { text }) => text },
    view: (h, text) => h.button.on("click", M.Click()).children(text),
  })
  return panel.implement({ component, commands })
}

test("a failed send never runs the handler and a lost acknowledgement never retries a write", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let saved = 1
        const worker = yield* Test.worker(Worker, {
          Get: () => Effect.succeed(saved),
          Set: (input) =>
            Effect.sync(() => {
              saved = input
              return saved
            }),
        })
        const { play } = yield* Test.popup(app(Panel), { bindings: [worker] })
        yield* worker.failNextSend(Worker.Set)
        yield* worker.dropNextReply(Worker.Set)
        yield* play.click("Ready")
        expect(play.root.model()).toBe("send")
        expect(saved).toBe(1)
        yield* worker.expectCalls(Worker.Set, 0)
        yield* play.click("send")
        expect(play.root.model()).toBe("send")
        expect(saved).toBe(2)
        yield* worker.expectCalls(Worker.Set, 1)
        yield* play.click("send")
        expect(play.root.model()).toBe("3")
        yield* worker.expectCalls(Worker.Get, 3)
        yield* worker.expectCalls(Worker.Set, 2)
      }),
    ),
  ))

test("strict request, success and error codecs apply to worker fixtures", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* Test.worker(Worker, {
          Get: () => Effect.succeed(-1),
          Set: (amount) => Effect.fail(new Refused({ amount })),
        })
        yield* worker.replyMalformed(Worker.Set, { _tag: "Success", value: "2", unexpected: true })
        expect(yield* Effect.flip(worker.call(Worker.Set, 0))).toMatchObject({ stage: "request" })
        yield* worker.expectCalls(Worker.Set, 0)
        expect(yield* Effect.flip(worker.call(Worker.Set, 2))).toMatchObject({ stage: "reply" })
        const refused = yield* Effect.flip(worker.call(Worker.Set, 3))
        expect(refused).toBeInstanceOf(Refused)
        expect(refused).toMatchObject({ amount: 3 })
        expect(yield* Effect.flip(worker.call(Worker.Get))).toMatchObject({ _tag: "ActionDefect" })
      }),
    ),
  ))

test("a delayed reply can arrive out of order and a restart cuts off pending deliveries", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* Test.worker(Worker, () => {
          let value = 0
          return { Get: () => Effect.sync(() => ++value) }
        })
        yield* worker.delayNextReply(Worker.Get, "5 seconds")
        const first = yield* Effect.forkChild(worker.call(Worker.Get), { startImmediately: true })
        expect(yield* worker.call(Worker.Get)).toBe(2)
        yield* TestClock.adjust("4 seconds")
        expect(first.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 second")
        expect(yield* Fiber.join(first)).toBe(1)
        yield* worker.delayNextReply(Worker.Get, "5 seconds")
        const pending = yield* Effect.forkChild(worker.call(Worker.Get), { startImmediately: true })
        yield* worker.expectCalls(Worker.Get, 3)
        yield* worker.restart()
        expect(yield* Effect.flip(Fiber.join(pending))).toMatchObject({ stage: "send" })
        expect(yield* worker.call(Worker.Get)).toBe(1)
        yield* worker.expectCalls(Worker.Get, 4)
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  ))

test("the production caller gate checks document and frame metadata before delivery", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handlers = { Read: () => Effect.succeed("allowed") }
        const valid = {
          url: "https://fixture.test/read/article",
          frameId: 0,
          tab: { id: 3, incognito: false },
        }
        for (const sender of [
          { ...valid, url: "https://forged.test/read/article" },
          { ...valid, frameId: 1 },
          { ...valid, id: "foreign" },
          { ...valid, origin: "https://forged.test" },
        ]) {
          const worker = yield* Test.worker(Worker, handlers, { sender })
          expect(yield* Effect.flip(worker.call(Worker.Read))).toMatchObject({ stage: "reply" })
          yield* worker.expectCalls(Worker.Read, 0)
        }
        const worker = yield* Test.worker(Worker, handlers, { sender: valid })
        expect(yield* worker.call(Worker.Read)).toBe("allowed")
        yield* worker.expectCalls(Worker.Read, 1)
      }),
    ),
  ))

test("Chrome returns an empty reply when a listener ignores a message from another extension page", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* Test.worker(
          Worker,
          { Get: () => Effect.succeed(1) },
          { sender: { url: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/other.html" } },
        )
        expect(yield* Effect.flip(worker.call(Worker.Get))).toMatchObject({
          _tag: "TransportError",
          stage: "reply",
        })
        yield* worker.expectCalls(Worker.Get, 0)
      }),
    ),
  ))

test("an explicit send failure in an individual action fixture represents an absent receiver", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { play } = yield* Test.popup(app(Panel), {
          bindings: [
            Test.action(Worker.Get, () => Effect.succeed(2)),
            Test.action(Worker.Set, { transportFailure: "send" }),
          ],
        })
        yield* play.click("Ready")
        expect(play.root.model()).toBe("send")
      }),
    ),
  ))

test("popup fixtures reject a different declaration reusing the same popup id", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const other = Chrome.Popup("Panel", { title: "Other", entry: "./other.ts" })
        const worker = yield* Test.worker(Worker, {})
        const error = yield* Effect.flip(Test.popup(app(other), { bindings: [worker] }))
        expect(error).toMatchObject({ _tag: "PlanError", details: { code: "LAPEL_ACTION_CALLER" } })
      }),
    ),
  ))

test("unexpected actions fail the fixture scope even if the UI catches the defect", async () => {
  await expect(
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* Test.worker(Worker, { Get: () => Effect.succeed(1) })
          const { play } = yield* Test.popup(app(Panel), { bindings: [worker] })
          yield* play.click("Ready")
        }),
      ),
    ),
  ).rejects.toThrow("Unexpected worker action: Counter/Set")
})

test("the fixture rejects unknown handlers and handles with a reused id", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handlers = { Get: () => Effect.succeed(1), Unknown: () => Effect.void }
        expect(yield* Effect.flip(Test.worker(Worker, handlers))).toMatchObject({
          _tag: "FixtureError",
          message: "Invalid worker fixture: Counter/Unknown",
        })
        const other = Chrome.Worker("Counter", { entry: "./other.ts", actions })
        const worker = yield* Test.worker(Worker, { Get: () => Effect.succeed(1) })
        const foreign = yield* Effect.exit(worker.call(other.Get))
        expect(foreign._tag).toBe("Failure")
        yield* worker.expectCalls(Worker.Get, 0)
        expect(yield* Effect.flip(worker.expectCalls(other.Get, 0))).toMatchObject({
          _tag: "FixtureError",
        })
        expect(yield* Effect.flip(worker.expectCalls(Worker.Get, 1))).toMatchObject({
          _tag: "FixtureError",
        })
      }),
    ),
  ))

test("individual worker action fixtures use worker encoding failures", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { play } = yield* Test.popup(app(Panel), {
          bindings: [
            Test.action(Worker.Get, () => Effect.succeed(2)),
            Test.action(Worker.Set, (amount) => Effect.succeed(-amount)),
          ],
        })
        yield* play.click("Ready")
        expect(play.root.model()).toBe("ActionDefect")
      }),
    ),
  ))

test("a closed fixture cannot be remounted or used to send requests", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* Effect.scoped(Test.worker(Worker, { Get: () => Effect.succeed(2) }))
        expect(yield* Effect.flip(Test.popup(app(Panel), { bindings: [worker] }))).toMatchObject({
          _tag: "FixtureError",
        })
        expect(yield* Effect.flip(worker.restart())).toMatchObject({ _tag: "FixtureError" })
        expect(yield* Effect.exit(worker.call(Worker.Get))).toMatchObject({ _tag: "Failure" })
      }),
    ),
  ))
