import { Context, Effect, Layer, Schema } from "effect"
import type { Component, View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { HtmlPlay, TestFiles, TestHtmlHost } from "effect/ui/html/testing"
import { TestHost } from "effect/ui/testing"
import type { Contract } from "../action.ts"
import * as Binding from "../binding.ts"
import { ActionDefect, TransportError } from "../browser/dispatch.ts"
import * as Browser from "../browser/index.ts"
import { clientCodec } from "../protocol.ts"
import type { Resource } from "../resource.ts"
import type { Target } from "../target.ts"
import type { Activation } from "./activation.ts"
import { Clipboard, ClipboardError } from "./clipboard.ts"
import { documentControls } from "./document-fixture.ts"
import { type Fixture, host, pageControls, prepare, read } from "./mount-fixture.ts"
import { activated as activationValue } from "./navigation.ts"
import type { PanelImplementation } from "./panel.ts"
import { backing, commit, follow, rejectWrite } from "./record-fixture.ts"
import { type Storage, storageCodec, storageFailure } from "./storage.ts"
import { workerAction } from "./worker-fixture.ts"

export * from "../testing/browser.ts"
export type { Fixture } from "./mount-fixture.ts"
export { overlay } from "./overlay-fixture.ts"
export { type DocumentCopy, documentRecovery } from "./document-fixture.ts"
export { storageCollection, storageRecord } from "./record-fixture.ts"
export { FixtureError, worker } from "./worker-fixture.ts"
export { scriptHost, workerHost } from "./worker-host.ts"

type Store<A> = ReturnType<typeof Storage<A>>
/** The extension pages a fixture can mount. */
type Page = "popup" | "newtab"

/** The document an overlay's content script reads, from whichever DOM the test brings. */
export const document = (page: Document): Fixture => ({
  name: "Document",
  targets: [Browser.document],
  install: (state) =>
    Effect.sync(() => {
      state.overrides.set(Browser.document, page)
    }),
})

/** What an overlay's activation passed to `start`. The activation itself does not run. */
export const activated = <A>(activation: Activation<A>, value: NoInfer<A>): Fixture => ({
  name: "Activation",
  targets: [activationValue(activation)],
  install: (state) =>
    Effect.sync(() => {
      state.overrides.set(activationValue(activation), value)
    }),
})

/** Each page gets fresh state, even when its fixture definitions are reused. */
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
  targets: [store.read, store.write, store.remove, store.changes],
  install: (state) =>
    Effect.gen(function* () {
      const { key, encode, decodeChange } = store[storageCodec]
      const value = backing(
        "initial" in options ? [[key, yield* encode(options.initial)]] : undefined,
      )
      const failure = storageFailure(key)
      state.backings.set(store, value)
      state.overrides.set(store.read, () =>
        options.failReads ? Effect.fail(failure(options.failReads)) : read(state, store),
      )
      state.overrides.set(store.write, (next: A) =>
        Effect.gen(function* () {
          const encoded = yield* encode(next)
          yield* rejectWrite(value, options.failWrites, failure)
          commit(value, [[key, encoded]])
        }),
      )
      state.overrides.set(store.remove, () =>
        Effect.gen(function* () {
          yield* rejectWrite(value, options.failWrites, failure)
          commit(value, [[key, undefined]])
        }),
      )
      state.overrides.set(store.changes, follow(value, decodeChange))
    }),
})

export const shortcut = (
  command: ReturnType<typeof Browser.Command>,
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

/** Build the production command services on the scheduler driven by HtmlPlay. */
const mount = Effect.fnUntraced(function* <
  Name extends string,
  Model,
  Message,
  Events,
  R,
  V extends View.Elements,
  L,
  H extends Page,
>(
  page: H,
  implementation: PanelImplementation<
    Component.Members<Name, Record<never, never>, Model, Message, Events, R | Html.Host, V, L>,
    R,
    H
  >,
  options: { readonly bindings: readonly Fixture[]; readonly target?: Target },
) {
  const state = host()
  const allowed = yield* prepare(implementation, options.bindings, state, page, options.target)
  const bindings = Layer.succeed(Binding.Bindings, {
    mode: "live",
    host: page,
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

  const controls = pageControls(state, context)
  return {
    play,
    files: Context.get(context, TestFiles.TestFiles),
    ...controls,
    /** The editor and surroundings of one document. Needs its documentRecovery fixture. */
    document: documentControls(state, TestHost.settle.pipe(Effect.provide(context))),
    closed: Effect.sync(() => state.closed),
    openedShortcuts: Effect.sync(() => state.openedShortcuts),
  }
})

/** Mount a popup over fixtures for every binding it uses. */
export const popup = <Name extends string, Model, Message, Events, R, V extends View.Elements, L>(
  implementation: PanelImplementation<
    Component.Members<Name, Record<never, never>, Model, Message, Events, R | Html.Host, V, L>,
    R
  >,
  options: { readonly bindings: readonly Fixture[]; readonly target?: Target },
) => mount("popup", implementation, options)

/** Mount a Chrome.NewTab page over fixtures for every binding it uses. */
export const newTab = <Name extends string, Model, Message, Events, R, V extends View.Elements, L>(
  implementation: PanelImplementation<
    Component.Members<Name, Record<never, never>, Model, Message, Events, R | Html.Host, V, L>,
    R,
    "newtab"
  >,
  options: { readonly bindings: readonly Fixture[]; readonly target?: Target },
) => mount("newtab", implementation, options)
