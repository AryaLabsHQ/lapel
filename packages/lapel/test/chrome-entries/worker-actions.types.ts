import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Context, Effect, Layer, Schema } from "effect"
import { resolve } from "../../src/binding.ts"
import { Panel, Reader } from "./resources.ts"

class Counter extends Context.Service<Counter, number>()("Test/Counter") {}
const Worker = Chrome.Worker("Count", {
  entry: "./count.ts",
  actions: {
    Add: Action.make({
      from: [Panel, Reader],
      payload: Schema.NumberFromString,
      success: Schema.Number,
      error: Schema.String,
    }),
  },
})

Worker.implement({
  layer: Layer.succeed(Counter, 1),
  actions: {
    Add: {
      uses: { sender: Chrome.sender },
      authorize: (sender, delta) => !!sender.id && delta > 0,
      run: ({ sender }, delta) =>
        Effect.gen(function* () {
          // @ts-expect-error Sender is supplied by Chrome and has no user-defined caller field.
          void sender.caller
          // @ts-expect-error Handlers receive the decoded value.
          delta.toUpperCase()
          return delta + (yield* Counter)
        }),
    },
  },
  events: {
    Before: {
      source: Chrome.Navigation.beforeNavigate,
      uses: {},
      run: (api, event) => {
        // @ts-expect-error A before-navigation event has no committed document id.
        void event.documentId
        // @ts-expect-error Uses from another handler do not leak to this one.
        void api.sender
        return Effect.asVoid(Counter)
      },
    },
    Event: {
      source: Chrome.Debugger.event,
      uses: {},
      run: (_, event) => Effect.log(event.source.tabId, event.method, event.params),
    },
  },
})
// @ts-expect-error Must implement the action table when one is declared.
Worker.implement(Effect.void)
// @ts-expect-error Missing Add.
Worker.implement({ actions: {} })
// @ts-expect-error The result must be a number.
Worker.implement({ actions: { Add: { uses: {}, run: () => Effect.succeed("bad") } } })
// @ts-expect-error The typed failure must be a string.
Worker.implement({ actions: { Add: { uses: {}, run: () => Effect.fail(1) } } })
// @ts-expect-error Counter requires a layer.
Worker.implement({ actions: { Add: { uses: {}, run: () => Counter } } })
Worker.implement({
  // @ts-expect-error An arbitrary DOM binding cannot run in a worker.
  actions: { Add: { uses: { doc: Chrome.document }, run: () => Effect.succeed(1) } },
})
// @ts-expect-error A worker cannot acquire its own remote action.
resolve({ add: Worker.Add }, "worker")
// @ts-expect-error Sender is only exposed on a worker.
resolve({ sender: Chrome.sender }, "content")

Effect.gen(function* () {
  const { add } = yield* resolve({ add: Worker.Add }, "popup")
  const result: number = yield* add(2)
  // @ts-expect-error The client accepts the decoded value.
  add("2")
  const { increment } = yield* resolve({ increment: Worker.Add }, "content")
  yield* increment(result)
})

const Prefs = Chrome.Storage.record("Prefs", { area: "local", fields: { enabled: Schema.Boolean } })
const Script = Chrome.ContentScript("PrefsScript", {
  entry: "./prefs.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_start",
  actions: { Read: Action.make({ payload: Schema.Boolean }) },
})
function layer(_prefs: unknown, _write: (id: number, value: boolean) => Effect.Effect<void>) {
  return Layer.succeed(Counter, 2)
}
Worker.implement({
  uses: { read: Prefs.read, write: Prefs.write, set: Script.Read },
  layer: ({ set, ...prefs }) =>
    layer(prefs, (id, value) => set.at({ tabId: id, frameId: 0 })(value).pipe(Effect.ignore)),
  actions: { Add: { uses: {}, run: () => Counter.useSync((n) => n) } },
  events: {
    Before: {
      source: Chrome.Navigation.beforeNavigate,
      uses: {},
      run: (_, { tabId }) => Counter.use((n) => Effect.log(tabId, n)),
    },
  },
})

class Missing extends Context.Service<Missing, number>()("Test/Missing") {}
Worker.implement({
  uses: { read: Prefs.read },
  layer: ({ read }) => layer(read, () => Effect.void),
  // @ts-expect-error This service is absent from the provided Layer.
  actions: { Add: { uses: {}, run: () => Missing.useSync((n) => n) } },
})

const actions = {
  add: (delta: number) => Effect.succeed(delta + 1),
  text: (delta: string) => Effect.succeed(delta.length),
  label: (delta: number) => Effect.succeed(String(delta)),
  fail: (delta: number) => Effect.fail(delta),
  count: () => Counter,
}
class MathService extends Context.Service<MathService, { actions: typeof actions }>()(
  "Test/Math",
) {}
const math = Layer.succeed(MathService, { actions })
const add = Chrome.Worker.action(MathService, (service) => service.actions.add, {
  authorize: (sender, input) => !!sender.id && input > 0,
})
Worker.implement({ layer: math, actions: { Add: add } })
// @ts-expect-error The service cannot be acquired without a layer.
Worker.implement({ actions: { Add: add } })
// @ts-expect-error An unrelated layer cannot supply the selected service.
Worker.implement({ layer: Layer.succeed(Counter, 1), actions: { Add: add } })
const count = Chrome.Worker.action(MathService, (service) => service.actions.count)
// @ts-expect-error The selected operation also requires Counter.
Worker.implement({ layer: math, actions: { Add: count } })
Worker.implement({ layer: Layer.merge(math, Layer.succeed(Counter, 1)), actions: { Add: count } })
const text = Chrome.Worker.action(MathService, (service) => service.actions.text)
// @ts-expect-error The method must accept the decoded number.
Worker.implement({ layer: math, actions: { Add: text } })
const label = Chrome.Worker.action(MathService, (service) => service.actions.label)
// @ts-expect-error The success schema requires a number.
Worker.implement({ layer: math, actions: { Add: label } })
const fail = Chrome.Worker.action(MathService, (service) => service.actions.fail)
// @ts-expect-error The typed error must be a string.
Worker.implement({ layer: math, actions: { Add: fail } })
// @ts-expect-error The selector must return an Effect operation.
Chrome.Worker.action(MathService, () => (delta: number) => delta)
const authorize = async () => true
// @ts-expect-error Authorization is synchronous.
Chrome.Worker.action(MathService, (service) => service.actions.add, { authorize })
