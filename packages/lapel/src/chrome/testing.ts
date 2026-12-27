import { Context, Effect, Layer, Schema } from "effect"
import type { Component, View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { HtmlPlay, TestFiles, TestHtmlHost } from "effect/ui/html/testing"
import { TestHost } from "effect/ui/testing"
import type { Contract } from "../action.ts"
import * as Binding from "../binding.ts"
import { ActionDefect, TransportError } from "../browser/dispatch.ts"
import type { Command } from "../browser/index.ts"
import { clientCodec } from "../protocol.ts"
import { createRegistry, Registry, Resource } from "../resource.ts"
import type { Target } from "../target.ts"
import { Clipboard, ClipboardError } from "./clipboard.ts"
import type { PanelImplementation } from "./panel.ts"
import { closePopup, openShortcuts } from "./popup.ts"
import { readStorageRecord } from "./record-fixture.ts"
import { type Storage, StorageError, storageCodec } from "./storage.ts"
import { FixtureError, workerAction } from "./worker-fixture.ts"

export * from "../testing/browser.ts"
export { storageRecord } from "./record-fixture.ts"
export { FixtureError, worker } from "./worker-fixture.ts"
export { scriptHost, workerHost } from "./worker-host.ts"

type Store<A> = ReturnType<typeof Storage<A>>

function host() {
  return {
    attempts: 0,
    writes: [] as string[],
    records: new Map<object, unknown>(),
    closed: 0,
    openedShortcuts: 0,
    overrides: new Map<object, unknown>(),
  }
}

type Host = ReturnType<typeof host>

export interface Fixture {
  readonly name: string
  readonly targets: readonly object[]
  readonly install: (state: Host) => Effect.Effect<void, StorageError | FixtureError>
}

/** Each popup gets fresh state, even when its fixture definitions are reused. */
export const clipboard = (
  options: { readonly failWrites?: ClipboardError["reason"] } = {},
): Fixture => ({
  name: "Clipboard/write",
  targets: [Clipboard.write],
  install: (state) =>
    Effect.sync(() => {
      state.overrides.set(Clipboard.write, (text: string) =>
        Effect.suspend(() => {
          state.attempts++
          if (options.failWrites)
            return Effect.fail(new ClipboardError({ reason: options.failWrites }))
          state.writes.push(text)
          return Effect.void
        }),
      )
    }),
})

function read<A>(state: Host, store: Store<A>) {
  const { key, decode } = store[storageCodec]
  return Effect.suspend(() =>
    state.records.has(store)
      ? decode(state.records.get(store))
      : Effect.fail(new StorageError({ key, reason: "Missing" })),
  )
}

export const storage = <A>(
  store: Store<A>,
  options: {
    readonly initial?: NoInfer<A>
    readonly failReads?: "ReadFailed"
    /** A rejected browser operation is typed. A defect models an unexpected host crash. */
    readonly failWrites?: "WriteFailed" | "Defect"
  } = {},
): Fixture => ({
  name: store.id,
  targets: [store.read, store.write],
  install: (state) =>
    Effect.gen(function* () {
      const { key, encode } = store[storageCodec]
      if ("initial" in options) state.records.set(store, yield* encode(options.initial))
      state.overrides.set(store.read, () =>
        options.failReads
          ? Effect.fail(new StorageError({ key, reason: options.failReads }))
          : read(state, store),
      )
      state.overrides.set(store.write, (value: A) =>
        Effect.gen(function* () {
          const encoded = yield* encode(value)
          if (options.failWrites === "Defect")
            return yield* Effect.die(new Error("Storage host defect"))
          if (options.failWrites)
            return yield* new StorageError({ key, reason: options.failWrites })
          state.records.set(store, encoded)
        }),
      )
    }),
})

export const shortcut = (
  command: ReturnType<typeof Command>,
  value: string | undefined,
): Fixture => ({
  name: command.id,
  targets: [command.shortcut],
  install: (state) =>
    Effect.sync(() => {
      state.overrides.set(command.shortcut, () => Effect.succeed(value || undefined))
    }),
})

type Handler<P, S, E, Stage extends string> =
  | ((input: NoInfer<P>) => Effect.Effect<NoInfer<S>, NoInfer<E>>)
  | { readonly transportFailure: Stage }

/** Replace a page or worker handler, preserving request validation before delivery. */
export function action<P, S, E, From extends readonly Resource<unknown>[] | undefined = undefined>(
  reference: Pick<Contract<P, S, E>, "id" | "rpc"> &
    Binding.Handle<"popup", unknown> & { readonly from?: From },
  handler: Handler<P, S, E, From extends undefined ? "inject" | "document" | "send" : "send">,
): Fixture {
  const call = reference.from
    ? workerAction(reference.rpc, reference.from, handler)
    : pageAction(reference, handler)
  return {
    name: reference.id,
    targets: [reference],
    install: (state) =>
      Effect.sync(() => {
        state.overrides.set(reference, call)
      }),
  }
}

function pageAction<P, S, E>(
  { id, rpc }: Pick<Contract<P, S, E>, "id" | "rpc">,
  handler: Handler<P, S, E, "inject" | "document" | "send">,
) {
  const codec = clientCodec(rpc)
  const receive = Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema), {
    onExcessProperty: "error",
  })
  const success = Schema.encodeEffect(Schema.toCodecJson(rpc.successSchema))
  const failure = Schema.encodeEffect(Schema.toCodecJson(rpc.errorSchema))
  const invalid = (cause: unknown) => new TransportError({ action: id, stage: "reply", cause })
  return (payload: P) =>
    Effect.gen(function* () {
      const request = (cause: unknown) =>
        new TransportError({ action: id, stage: "request", cause })
      const encoded = yield* codec.payload(payload).pipe(Effect.mapError(request))
      if (typeof handler !== "function")
        return yield* new TransportError({ action: id, stage: handler.transportFailure })
      const input = yield* receive(encoded).pipe(Effect.mapError(request))
      return yield* Effect.suspend(() => handler(input)).pipe(
        Effect.matchEffect({
          onSuccess: (value) =>
            success(value).pipe(Effect.flatMap(codec.success), Effect.mapError(invalid)),
          onFailure: (error) =>
            failure(error).pipe(
              Effect.flatMap(codec.failure),
              Effect.mapError(invalid),
              Effect.flatMap(Effect.fail),
            ),
        }),
        Effect.catchDefect(() =>
          Effect.fail(
            new ActionDefect({ action: id, message: "Action execution or encoding failed" }),
          ),
        ),
      )
    })
}

const prepare = Effect.fnUntraced(function* (
  { definitions, owner }: Pick<PanelImplementation<unknown, never>, "definitions" | "owner">,
  fixtures: readonly Fixture[],
  state: Host,
  target?: Target,
) {
  const allowed = new Set<string>()
  const required = new Map<object, string>()
  const graph = createRegistry("BrowserTest", target)
  if (owner instanceof Resource) yield* owner.pipe(Effect.provideService(Registry, graph))
  for (const { id, uses } of definitions) {
    // Keep production host and resource checks while recording the exact handles to replace.
    const setup = Binding.resolve(uses, "popup").pipe(
      Effect.updateService(Binding.Bindings, (access) =>
        access.mode === "plan"
          ? ({
              ...access,
              record(capability) {
                access.record(capability)
                if (!capability.composite && capability.identity)
                  required.set(capability.identity, capability.id)
              },
            } satisfies typeof access)
          : access,
      ),
    )
    const ids = yield* Binding.discover(id, "popup", setup).pipe(
      Effect.provideService(Registry, graph),
    )
    for (const name of ids) allowed.add(name)
  }

  state.overrides.set(closePopup, () =>
    Effect.sync(() => {
      state.closed++
    }),
  )
  state.overrides.set(openShortcuts, () =>
    Effect.sync(() => {
      state.openedShortcuts++
    }),
  )
  for (const fixture of fixtures) {
    if (!fixture.targets.some((target) => required.has(target))) {
      return yield* new FixtureError({ message: `Unplanned popup fixture: ${fixture.name}` })
    }
    if (fixture.targets.some((target) => state.overrides.has(target))) {
      return yield* new FixtureError({ message: `Duplicate popup fixture: ${fixture.name}` })
    }
    yield* fixture.install(state)
  }
  for (const [target, name] of required) {
    if (!state.overrides.has(target))
      return yield* new FixtureError({ message: `Missing popup fixture: ${name}` })
  }
  return allowed
})

/** Build the production command services on the scheduler driven by HtmlPlay. */
export const popup = Effect.fnUntraced(function* <
  Name extends string,
  Model,
  Message,
  Events,
  R,
  V extends View.Elements,
  L,
>(
  implementation: PanelImplementation<
    Component.Members<Name, Record<never, never>, Model, Message, Events, R | Html.Host, V, L>,
    R
  >,
  options: { readonly bindings: readonly Fixture[]; readonly target?: Target },
) {
  const state = host()
  const allowed = yield* prepare(implementation, options.bindings, state, options.target)
  const bindings = Layer.succeed(Binding.Bindings, {
    mode: "live",
    host: "popup",
    ...(options.target && { target: options.target.name }),
    allowed,
    overrides: state.overrides,
  })
  const services = implementation.layer.pipe(
    Layer.provide(bindings),
    Layer.provideMerge(Layer.mergeAll(TestHost.layer(), TestHtmlHost.layer(), TestFiles.layer)),
  )
  const context = yield* Layer.build(services)
  const play = yield* HtmlPlay.make(implementation.component, {}).pipe(Effect.provide(context))
  return {
    play,
    files: Context.get(context, TestFiles.TestFiles),
    clipboard: {
      attempts: Effect.sync(() => state.attempts),
      writes: Effect.sync(() => state.writes.slice()),
    },
    storage: {
      read: <A>(store: Store<A>) => read(state, store),
      readRecord: readStorageRecord(state),
    },
    closed: Effect.sync(() => state.closed),
    openedShortcuts: Effect.sync(() => state.openedShortcuts),
  }
})
