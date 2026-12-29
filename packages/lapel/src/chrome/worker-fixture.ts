import { Data, type Duration, Effect, Exit, Fiber, Scope } from "effect"
import type { Contract } from "../action.ts"
import type { Resource } from "../resource.ts"
import { acceptWorker, invokeWorker, route, type Sender } from "./channel.ts"
import { validMatches } from "./matches.ts"
import type { Fixture } from "./testing.ts"
import { type Method, methods } from "./worker-actions.ts"

export class FixtureError extends Data.TaggedError("FixtureError")<{
  readonly message: string
}> {}

type Reference = Pick<Method<unknown, unknown, unknown>, "id" | "rpc" | "from">
type Methods = Readonly<Record<string, Reference>>
type Handlers<M extends Methods> = {
  readonly [K in keyof M]?: (
    input: M[K]["rpc"]["payloadSchema"]["Type"],
    sender: Sender,
  ) => Effect.Effect<M[K]["rpc"]["successSchema"]["Type"], M[K]["rpc"]["errorSchema"]["Type"]>
}

type Fault = Data.TaggedEnum<{
  Send: Record<never, never>
  Drop: Record<never, never>
  Malformed: { readonly reply: unknown }
  Delay: { readonly duration: Duration.Input }
}>
const Fault = Data.taggedEnum<Fault>()

// A dropped or delayed reply still runs the handler, unlike a rejected send.
const deliver = Effect.fnUntraced(function* (
  response: Effect.Effect<unknown>,
  fault: Fault | undefined,
) {
  const reply = yield* response
  switch (fault?._tag) {
    case "Drop":
      return yield* Effect.fail("Reply lost")
    case "Malformed":
      return fault.reply
    case "Delay":
      yield* Effect.sleep(fault.duration)
  }
  return reply
})

const id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const runtime = {
  id,
  getManifest: () => ({
    action: { default_popup: "popup.html" },
    chrome_url_overrides: { newtab: "newtab.html" },
  }),
  getURL: (path: string) => `chrome-extension://${id}/${path}`,
}
const popup: Sender = Object.freeze({ id, url: runtime.getURL("popup.html"), frameId: 0 })
const newTab: Sender = Object.freeze({ id, url: runtime.getURL("newtab.html"), frameId: 0 })

/** An address the pattern matches. The fixture has no page of its own to report. */
const sampleUrl = (pattern: string) =>
  pattern === "<all_urls>"
    ? "https://example.test/"
    : pattern
        .replace(/^\*:/, "https:")
        .replace("://*/", "://example.test/")
        .replace("://*.", "://")
        .replaceAll("*", "")

/** What Chrome reports for a content script's message: its tab, top frame and live document. */
function contentSender([pattern]: readonly string[]): Sender | undefined {
  if (pattern === undefined) return
  const url = sampleUrl(pattern)
  return {
    id,
    url,
    origin: new URL(url).origin,
    frameId: 0,
    documentId: "fixture-document",
    documentLifecycle: "active",
    tab: { id: 1, url, incognito: false, windowId: 1, active: true },
  }
}

/**
 * Send as the extension page that may call the action, the popup when both may.
 * An action only content scripts may call is sent as the first of them.
 */
function pageSender(from: readonly Resource<unknown>[]): Sender {
  if (from.some(({ type }) => type === "Browser.Popup")) return popup
  if (from.some(({ type }) => type === "Chrome.NewTab")) return newTab
  const matches = from.flatMap((caller) =>
    "matches" in caller &&
    validMatches(caller.matches, "broadAccess" in caller ? caller.broadAccess : undefined)
      ? caller.matches
      : [],
  )
  return contentSender(matches) ?? popup
}

export function workerAction<P, S, E>(
  rpc: Contract<P, S, E>["rpc"],
  from: readonly Resource<unknown>[],
  handler:
    | ((input: P) => Effect.Effect<S, E>)
    | { readonly transportFailure: "inject" | "document" | "send" },
) {
  if (typeof handler !== "function") {
    if (handler.transportFailure !== "send")
      throw new FixtureError({
        message: `Worker actions cannot simulate ${handler.transportFailure}`,
      })
    return (input: P) => invokeWorker(rpc, input, () => Effect.fail("Worker unavailable"))
  }
  const routes = [route(rpc, handler, undefined, from)]
  return (input: P) =>
    invokeWorker(
      rpc,
      input,
      (message) => acceptWorker(routes, message, pageSender(from), runtime) ?? Effect.void,
    )
}

/**
 * Script a subset of an extension worker's actions. Missing handlers fail on use,
 * including when an Effect UI command catches the failure. A factory recreates
 * volatile state at each restart. Calls count authorized handler invocations.
 * A custom sender applies to direct calls. Popup and new tab bindings always use their own page.
 */
export const worker = Effect.fnUntraced(function* <M extends Methods>(
  resource: { readonly id: string; readonly [methods]: M },
  script: Handlers<NoInfer<M>> | (() => Handlers<NoInfer<M>>),
  options: { readonly sender?: Sender } = {},
) {
  const declared = resource[methods]
  const states = new Map<Reference, { calls: number; faults: Fault[] }>()
  for (const action of Object.values(declared)) {
    states.set(action, { calls: 0, faults: [] })
  }
  const scope = yield* Effect.scope
  const start = Effect.gen(function* () {
    const handlers = typeof script === "function" ? script() : script
    const routes = new Map<Reference, ReturnType<typeof route<unknown, unknown, unknown>>>()
    for (const [name, handler] of Object.entries(handlers)) {
      const action = declared[name]
      const state = action && states.get(action)
      if (!action || !state || typeof handler !== "function")
        return yield* new FixtureError({
          message: `Invalid worker fixture: ${resource.id}/${name}`,
        })
      routes.set(
        action,
        route(
          action.rpc,
          (input, sender) => {
            state.calls++
            return handler(input, sender)
          },
          undefined,
          action.from,
        ),
      )
    }
    return { routes, lifetime: yield* Scope.fork(scope) }
  })
  let current = yield* start
  let unexpected: FixtureError | undefined
  let closed = false
  yield* Effect.addFinalizer(() => {
    closed = true
    return unexpected ? Effect.die(unexpected) : Effect.void
  })

  function lookup(action: Reference) {
    return Effect.suspend(() => {
      const state = states.get(action)
      if (closed)
        return Effect.fail(new FixtureError({ message: `Closed worker fixture: ${resource.id}` }))
      return state
        ? Effect.succeed(state)
        : Effect.fail(new FixtureError({ message: `Unknown worker action: ${action.id}` }))
    })
  }

  const dispatch = (action: Reference, input: unknown, sender: Sender) =>
    Effect.gen(function* () {
      // Keep fixture mistakes outside the transport, which sanitizes all failures.
      const state = yield* Effect.orDie(lookup(action))
      const { routes, lifetime } = current
      const endpoint = routes.get(action)
      if (!endpoint) {
        unexpected ??= new FixtureError({ message: `Unexpected worker action: ${action.id}` })
        return yield* Effect.die(unexpected)
      }
      return yield* invokeWorker(action.rpc, input, (message) =>
        Effect.gen(function* () {
          const fault = state.faults.shift()
          if (fault?._tag === "Send") return yield* Effect.fail("Worker unavailable")
          const response = acceptWorker([endpoint], message, sender, runtime)
          // Chrome resolves an unclaimed message to undefined when the listener exists.
          if (!response) return undefined
          // Restarting the worker interrupts pending requests, including delayed replies.
          const fiber = yield* Effect.forkIn(deliver(response, fault), lifetime, {
            startImmediately: true,
          })
          const exit = yield* Fiber.await(fiber)
          if (Exit.hasInterrupts(exit)) return yield* Effect.fail("Worker stopped")
          return yield* exit
        }),
      )
    })

  function call<S, E>(action: Method<void, S, E>): ReturnType<typeof invokeWorker<void, S, E>>
  function call<P, S, E>(
    action: Method<P, S, E>,
    input: NoInfer<P>,
  ): ReturnType<typeof invokeWorker<P, S, E>>
  function call(action: Reference, input?: unknown) {
    return dispatch(
      action,
      input,
      options.sender ? { id, ...options.sender } : pageSender(action.from),
    )
  }

  const fixture: Fixture = {
    name: resource.id,
    targets: [...states.keys()],
    install: (state) =>
      Effect.gen(function* () {
        if (closed)
          return yield* new FixtureError({ message: `Closed worker fixture: ${resource.id}` })
        for (const action of states.keys()) {
          state.overrides.set(action, (input: unknown) =>
            dispatch(action, input, pageSender(action.from)),
          )
        }
      }),
  }
  const enqueue = (action: M[keyof M], fault: Fault) =>
    Effect.map(lookup(action), (state) => {
      state.faults.push(fault)
    })
  return {
    ...fixture,
    call,
    expectCalls: (action: M[keyof M], count: number) =>
      Effect.flatMap(lookup(action), ({ calls }) =>
        calls === count
          ? Effect.void
          : Effect.fail(
              new FixtureError({
                message: `Expected ${count} calls to ${action.id}, got ${calls}`,
              }),
            ),
      ),
    failNextSend: (action: M[keyof M]) => enqueue(action, Fault.Send()),
    dropNextReply: (action: M[keyof M]) => enqueue(action, Fault.Drop()),
    replyMalformed: (action: M[keyof M], reply: unknown) =>
      enqueue(action, Fault.Malformed({ reply })),
    delayNextReply: (action: M[keyof M], duration: Duration.Input) =>
      enqueue(action, Fault.Delay({ duration })),
    restart: () =>
      Effect.gen(function* () {
        if (closed)
          return yield* new FixtureError({ message: `Closed worker fixture: ${resource.id}` })
        const previous = current
        current = yield* start
        yield* Scope.close(previous.lifetime, Exit.void)
      }),
  }
})
