import { afterEach, expect, test } from "bun:test"
import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Context, Effect, Exit, Layer, Schema, Scope } from "effect"
import * as Binding from "../../src/binding.ts"
import { start } from "../../src/browser/startup.ts"
import type { Reply } from "../../src/protocol.ts"
import { Panel, Reader } from "./resources.ts"
import { inspect } from "./worker-plan-entry.ts"

const original = Object.getOwnPropertyDescriptor(globalThis, "chrome")
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "chrome", original)
  else Reflect.deleteProperty(globalThis, "chrome")
})

function listeners<F>() {
  const active = new Set<F>()
  return {
    active,
    addListener(listener: F) {
      active.add(listener)
    },
    removeListener(listener: F) {
      active.delete(listener)
    },
  }
}

const popup = { id: "example", url: "chrome-extension://example/popup.html" }
function platform() {
  const onMessage =
    listeners<
      (payload: unknown, sender: Chrome.Sender, reply: (reply: Reply) => void) => true | undefined
    >()
  const onCommitted = listeners<(details: { documentId: string }) => void>()
  const onDetach = listeners<(debuggee: { tabId: number }, reason: string) => void>()
  const onRemoved =
    listeners<(tabId: number, info: { windowId: number; isWindowClosing: boolean }) => void>()
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      runtime: {
        id: popup.id,
        getManifest: () => ({ action: { default_popup: "popup.html" } }),
        getURL: (file: string) => `chrome-extension://example/${file}`,
        onMessage,
      },
      webNavigation: { onCommitted },
      debugger: { onDetach },
      tabs: { onRemoved },
    },
  })
  return { onMessage, onCommitted, onDetach, onRemoved }
}

class State extends Context.Service<State, { readonly prefix: string; count: number }>()(
  "Test/State",
) {}
const prefix = Binding.handle<"worker", string>(() => ({ id: "Prefix", get: () => "seen" }))
const Worker = Chrome.Worker("Worker", {
  entry: "./worker-plan-entry.ts",
  permissions: { webNavigation: "Notice navigation", debugger: "Release debugger state" },
  actions: {
    Save: Action.make({
      from: [Panel],
      payload: Schema.String,
      success: Schema.Number,
      error: Schema.String,
    }),
    Pending: Action.make({ from: [Panel] }),
  },
})

test("register first, share one scoped layer across actions and events and discard it on restart", async () => {
  const { onMessage, onCommitted, onDetach, onRemoved } = platform()
  const history: string[] = []
  const counts = () =>
    [onMessage, onCommitted, onDetach, onRemoved].map((event) => event.active.size)
  const authorize = (sender: Chrome.Sender, input: string) =>
    sender.id === popup.id && input.length > 0
  const worker = Worker.implement({
    uses: { prefix },
    layer: ({ prefix }) =>
      Layer.effect(
        State,
        Effect.gen(function* () {
          expect(counts()).toEqual([1, 1, 1, 1])
          history.push("start")
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              history.push("stop")
            }),
          )
          return { prefix, count: 0 }
        }),
      ),
    actions: {
      Save: {
        uses: { sender: Chrome.sender },
        authorize,
        run: ({ sender }, value) =>
          Effect.gen(function* () {
            const state = yield* State
            history.push(`${state.prefix}:${sender.url}:${value}`)
            if (value === "reject") return yield* Effect.fail("rejected")
            return ++state.count
          }),
      },
      Pending: {
        uses: {},
        run: () =>
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                expect(counts()).toEqual([0, 0, 0, 0])
                history.push("interrupt")
              }),
            ),
          ),
      },
    },
    events: {
      Navigate: {
        source: Chrome.Navigation.committed,
        uses: {},
        run: (_, event) =>
          Effect.gen(function* () {
            const state = yield* State
            history.push(`${event.documentId}:${++state.count}`)
          }),
      },
      Detach: {
        source: Chrome.Debugger.detached,
        uses: {},
        run: (_, event) =>
          Effect.sync(() => {
            history.push(`${event.source.tabId}:${event.reason}`)
          }),
      },
      CloseTab: {
        source: Chrome.Tabs.removed,
        uses: { prefix },
        run: ({ prefix }, event) =>
          Effect.sync(() => {
            history.push(`${prefix}:${event.tabId}:${event.windowId}`)
          }),
      },
    },
  })
  expect(history).toEqual([])
  expect(worker.issue).toBeUndefined()
  expect(worker.definitions.find(({ id }) => id === "Worker/Navigate")).toMatchObject({
    source: "webNavigation.onCommitted",
    permissions: ["webNavigation"],
  })
  expect(worker.definitions.find(({ id }) => id === "Worker/Save")?.authorize).toBe(authorize)
  const result = await Effect.runPromise(inspect(Effect.all([Worker, Panel]), worker))
  const entries = result.worker?.entries
  if (!entries) throw new Error("Expected a worker plan")
  const stale = entries.map((entry) =>
    entry.id === "Worker/Save" ? { ...entry, from: ["Other"] } : entry,
  )
  expect(() => start(worker.setup(stale))).toThrow("Unplanned worker callers")
  expect(counts()).toEqual([0, 0, 0, 0])
  const setup = worker.setup(entries)
  for (let wake = 0; wake < 2; wake++) {
    history.length = 0
    const scope = Scope.makeUnsafe()
    start(setup, scope)
    const send = onMessage.active.values().next().value
    if (!send) throw new Error("Missing message listener")
    const save = (payload: unknown) => ({ _tag: "lapel/Worker", action: Worker.Save.id, payload })
    const replies: Reply[] = []
    const respond = (reply: Reply) => {
      replies.push(reply)
    }
    expect(send(save("frame"), { ...popup, frameId: 1 }, respond)).toBeUndefined()
    expect(send(save(7), popup, respond)).toBeUndefined()
    expect(send(save(""), popup, respond)).toBeUndefined()
    expect(history).toEqual(["start"])
    for (const committed of onCommitted.active) committed({ documentId: "first" })
    for (const detach of onDetach.active) detach({ tabId: 42 }, "target_closed")
    for (const close of onRemoved.active) close(42, { windowId: 3, isWindowClosing: false })
    expect(history).toEqual(["start", "first:1", "42:target_closed", "seen:42:3"])
    expect(send(save("saved"), popup, respond)).toBe(true)
    expect(send(save("reject"), popup, respond)).toBe(true)
    expect(replies).toEqual([
      { _tag: "Success", value: 2 },
      { _tag: "Failure", error: "rejected" },
    ])
    expect(history.at(-2)).toBe(`seen:${popup.url}:saved`)
    expect(
      send({ _tag: "lapel/Worker", action: Worker.Pending.id, payload: null }, popup, respond),
    ).toBe(true)
    await Effect.runPromise(Scope.close(scope, Exit.void))
    expect(counts()).toEqual([0, 0, 0, 0])
    expect(history.slice(-2)).toEqual(["interrupt", "stop"])
    expect(replies.at(-1)?._tag).toBe("Defect")
  }
})

test("service actions dispatch only authorized, decoded requests against the current layer", async () => {
  const { onMessage } = platform()
  const Tally = Chrome.Worker("Tally", {
    entry: "./worker-plan-entry.ts",
    actions: {
      Add: Action.make({
        from: [Panel],
        payload: Schema.NumberFromString,
        success: Schema.Number,
        error: Schema.Literal("Negative"),
      }),
      Read: Action.make({ from: [Panel], success: Schema.Number }),
    },
  })
  class Counter extends Context.Service<
    Counter,
    {
      readonly add: (delta: number) => Effect.Effect<number, "Negative">
      readonly read: () => Effect.Effect<number>
    }
  >()("Test/Tally") {}
  // @ts-expect-error An untyped caller must not silently lose the authorization check.
  expect(() => Chrome.Worker.action(Counter, (counter) => counter.add, {})).toThrow("authorize")
  const history: string[] = []
  const worker = Tally.implement({
    uses: { prefix },
    layer: ({ prefix }) =>
      Layer.effect(
        Counter,
        Effect.gen(function* () {
          let value = 0
          history.push(prefix)
          yield* Effect.addFinalizer(() => Effect.sync(() => history.push("stop")))
          return Counter.of({
            add: (delta) =>
              delta < 0 ? Effect.fail("Negative") : Effect.sync(() => (value += delta)),
            read: () => Effect.sync(() => value),
          })
        }),
      ),
    actions: {
      Add: Chrome.Worker.action(
        Counter,
        (counter) => {
          history.push("selected")
          return counter.add
        },
        { authorize: (sender, delta) => !sender.tab?.incognito && delta !== 0 },
      ),
      Read: Chrome.Worker.action(Counter, (counter) => counter.read),
    },
  })
  const plan = await Effect.runPromise(inspect(Effect.all([Tally, Panel]), worker))
  expect(history).toEqual([])
  const entries = plan.worker?.entries
  if (!entries) throw new Error("Expected a worker plan")
  expect(entries).toContainEqual({ id: "Tally/start", kind: "start", bindings: ["Prefix"] })
  for (let wake = 0; wake < 2; wake++) {
    history.length = 0
    const scope = Scope.makeUnsafe()
    start(worker.setup(entries), scope)
    const send = onMessage.active.values().next().value
    if (!send) throw new Error("Missing message listener")
    const replies: Reply[] = []
    const request = (action: string, payload: unknown, sender: Chrome.Sender = popup) =>
      send({ _tag: "lapel/Worker", action, payload }, sender, (reply) => replies.push(reply))
    expect(request(Tally.Add.id, "2", { ...popup, id: "other" })).toBeUndefined()
    expect(request(Tally.Add.id, "2", { ...popup, frameId: 1 })).toBeUndefined()
    expect(request(Tally.Add.id, "2", { ...popup, tab: { incognito: true } })).toBeUndefined()
    expect(request(Tally.Add.id, 2)).toBeUndefined()
    expect(request(Tally.Add.id, "0")).toBeUndefined()
    expect(history).toEqual(["seen"])
    expect(request(Tally.Add.id, "2")).toBe(true)
    expect(request(Tally.Add.id, "-1")).toBe(true)
    expect(request(Tally.Read.id, null)).toBe(true)
    expect(replies).toEqual([
      { _tag: "Success", value: 2 },
      { _tag: "Failure", error: "Negative" },
      { _tag: "Success", value: 2 },
    ])
    await Effect.runPromise(Scope.close(scope, Exit.void))
    expect(history).toEqual(["seen", "selected", "selected", "stop"])
    expect(onMessage.active.size).toBe(0)
  }
})

test("suspended layer setup removes listeners immediately", () => {
  const { onRemoved } = platform()
  const Plain = Chrome.Worker("Plain", { entry: "./worker.ts" })
  const worker = Plain.implement({
    layer: Layer.effect(State, Effect.never),
    events: {
      Remove: { source: Chrome.Tabs.removed, uses: {}, run: () => Effect.asVoid(State) },
    },
  })
  expect(() =>
    start(
      worker.setup([
        { id: "Plain/start", kind: "start", bindings: [] },
        { id: "Plain/Remove", kind: "event", bindings: [], source: "tabs.onRemoved" },
      ]),
    ),
  ).toThrow("Setup must be synchronous")
  expect(onRemoved.active.size).toBe(0)
})

test("planning rejects unproven caller identities, missing grants, and sender outside a dispatch", async () => {
  const entry = "./worker-plan-entry.ts"
  const impostor = Chrome.Popup("Panel", { title: "Lookalike", entry: "./popup.ts" })
  for (const from of [undefined, [], [Panel, Panel], [impostor], [Reader]]) {
    const worker = Chrome.Worker("Test", {
      entry,
      actions: { Read: Action.make(from ? { from } : {}) },
    })
    const implementation = worker.implement({
      actions: { Read: { uses: {}, run: () => Effect.void } },
    })
    const error = await Effect.runPromise(
      Effect.flip(inspect(Effect.all([worker, Panel]), implementation)),
    )
    expect(error.details).toMatchObject({ code: "LAPEL_ACTION_CALLER", resource: "Test/Read" })
  }

  const Plain = Chrome.Worker("Plain", { entry })
  for (const source of [Chrome.Navigation.historyChanged, Chrome.Debugger.event]) {
    const impl = Plain.implement({
      events: { Observe: { source, uses: {}, run: () => Effect.void } },
    })
    const error = await Effect.runPromise(Effect.flip(inspect(Plain, impl)))
    expect(error.details).toMatchObject({
      code: "LAPEL_WORKER_PERMISSION",
      resource: "Plain/Observe",
    })
  }

  const indirect = Binding.make("Caller", {
    uses: { sender: Chrome.sender },
    run: ({ sender }) => Effect.succeed(sender),
  })
  for (const impl of [
    Plain.implement({ uses: { indirect }, layer: () => Layer.empty }),
    Plain.implement({
      events: {
        Close: {
          source: Chrome.Tabs.removed,
          uses: { sender: Chrome.sender },
          run: () => Effect.void,
        },
      },
    }),
  ]) {
    const error = await Effect.runPromise(Effect.flip(inspect(Plain, impl)))
    expect(error.details?.code).toBe("LAPEL_BINDING_HOST")
  }

  const Other = Chrome.Worker("Plain", { entry })
  const mismatch = await Effect.runPromise(
    Effect.flip(
      inspect(
        Plain,
        Other.implement({
          events: { Remove: { source: Chrome.Tabs.removed, uses: {}, run: () => Effect.void } },
        }),
      ),
    ),
  )
  expect(mismatch.details?.code).toBe("LAPEL_WORKER_CONTRACT")
  expect(mismatch.message).toContain("same declaration")
})

test("planning records each event and never starts its layer", async () => {
  const Observer = Chrome.Worker("Observer", {
    entry: "./worker-plan-entry.ts",
    permissions: { debugger: "Release stale sessions" },
  })
  const implementation = Observer.implement({
    layer: () => {
      throw new Error("Planning cannot start the worker")
    },
    events: {
      Stop: { source: Chrome.Debugger.detached, uses: {}, run: () => Effect.void },
      Close: { source: Chrome.Tabs.removed, uses: {}, run: () => Effect.void },
    },
  })
  const result = await Effect.runPromise(inspect(Observer, implementation))
  expect(result.manifest.permissions).toEqual(["debugger"])
  expect(result.worker?.entries).toEqual([
    { id: "Observer/Close", kind: "event", bindings: [], source: "tabs.onRemoved" },
    { id: "Observer/Stop", kind: "event", bindings: [], source: "debugger.onDetach" },
    { id: "Observer/start", kind: "start", bindings: [] },
  ])
})
