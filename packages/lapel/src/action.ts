import { Effect, Schema } from "effect"
import { Rpc } from "effect/rpc"
import * as Binding from "./binding.ts"
import { Bindings, define, discover } from "./binding.ts"
import type { ActionDefect, TransportError } from "./browser/dispatch.ts"
import { invokeLocal, invokeRemote } from "./browser/invoke.ts"
import { type Endpoint, Reply } from "./protocol.ts"
import type { ScriptRegistration } from "./registration.ts"
import { type Resource, make as resource, validId } from "./resource.ts"

type Codec<A> = Schema.Codec<A, unknown>

export interface Reference {
  readonly id: string
  readonly file: string
}

export interface Action<P, S, E> extends Resource<Reference> {
  readonly rpc: Rpc.Rpc<string, Codec<P>, Codec<S>, Codec<E>>
  readonly contract: Contract<P, S, E>
  readonly endpoint: (
    allowed: readonly string[],
    endpoints?: ReadonlyMap<string, Endpoint>,
  ) => Endpoint
}

type Setup<P, S, E> = Effect.Effect<(input: P) => Effect.Effect<S, E>, never, Bindings>

const defect = (message: string) => Reply.cases.Defect.make({ message })

function endpointFor<P, S, E>(
  rpc: Rpc.Rpc<string, Codec<P>, Codec<S>, Codec<E>>,
  setup: Setup<P, S, E>,
  allowed: readonly string[],
  endpoints: ReadonlyMap<string, Endpoint>,
): Endpoint {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema), {
    onExcessProperty: "error",
  })
  const success = Schema.encodeEffect(Schema.toCodecJson(rpc.successSchema))
  const failure = Schema.encodeEffect(Schema.toCodecJson(rpc.errorSchema))
  // Only a valid invocation can initialize the host. Cache setup, never a handler's result.
  const acquire = Effect.runSync(
    Effect.cached(
      Effect.provideService(setup, Bindings, {
        mode: "live",
        host: "content",
        scriptId: rpc._tag.slice(0, rpc._tag.indexOf("/")),
        endpoints,
        allowed: new Set(allowed),
      }),
    ),
  )
  return {
    id: rpc._tag,
    handle: (payload) =>
      decode(payload).pipe(
        Effect.matchEffect({
          onFailure: () => Effect.succeed(defect("Invalid action payload")),
          onSuccess: (input) =>
            Effect.gen(function* () {
              const handler = yield* acquire
              return yield* handler(input).pipe(
                Effect.matchEffect({
                  onSuccess: (value) =>
                    success(value).pipe(Effect.map((value) => Reply.cases.Success.make({ value }))),
                  onFailure: (error) =>
                    failure(error).pipe(Effect.map((error) => Reply.cases.Failure.make({ error }))),
                }),
              )
            }),
        }),
        Effect.catchCause(() => Effect.succeed(defect("Action execution or encoding failed"))),
      ),
  }
}

export interface Schemas<P, S, E> {
  /** Only worker actions accept a caller list. */
  readonly from?: readonly Resource<unknown>[]
  readonly payload?: Codec<P>
  readonly success?: Codec<S>
  readonly error?: Codec<E>
}

export interface Contract<P, S, E> {
  readonly host: string
  readonly id: string
  readonly file: string
  readonly rpc: Action<P, S, E>["rpc"]
  readonly owner: Resource<void>
  readonly implement: (setup: Setup<P, S, E>) => Action<P, S, E>
}

/** The shared contract names a host and schemas, without importing the page implementation. */
export const contract =
  (host: Resource<ScriptRegistration>) =>
  <P = void, S = void, E = never>(name: string, schemas: Schemas<P, S, E>): Contract<P, S, E> => {
    const id = `${host.id}/${name}`
    const rpc = Rpc.make(id, schemas)
    const definition: Contract<P, S, E> = {
      id,
      host: host.id,
      rpc,
      file: `content/${host.id}.js`,
      owner: resource(
        "Action.Contract",
        `Contract/${id}`,
        Effect.gen(function* () {
          const script = yield* host
          script.contracts.set(id, definition)
        }),
      ),
      implement(setup) {
        const node = resource(
          "Action",
          id,
          Effect.gen(function* () {
            const script = yield* host
            const bindings = yield* discover(id, "content", setup)
            script.actions.set(id, { declaration: node, bindings })
            return { id, file: script.file }
          }),
        )
        return Object.assign(node, {
          rpc,
          contract: definition,
          endpoint: (
            allowed: readonly string[],
            endpoints: ReadonlyMap<string, Endpoint> = new Map(),
          ) => endpointFor(rpc, setup, allowed, endpoints),
        })
      },
    }
    return definition
  }

export const on =
  (host: Resource<ScriptRegistration>) =>
  <P = void, S = void, E = never>(
    name: string,
    schemas: Schemas<P, S, E>,
    setup: Setup<NoInfer<P>, NoInfer<S>, NoInfer<E>>,
  ): Action<P, S, E> =>
    contract(host)(name, schemas).implement(setup)

/** Call a sibling through its existing endpoint so both routes share setup and validation. */
export const local = <P, S, E>(target: Action<P, S, E>) =>
  Bindings.use((access) => {
    return define(`Local/${target.id}`, {
      owner: target,
      hosts: ["content"],
      localTo: target.contract.host,
      run: (payload: P) =>
        invokeLocal(target.rpc, access.mode === "live" ? access.endpoints : undefined, payload),
    })
  })

export const definition = Symbol("lapel/action")
export const make = <P = void, S = void, E = never>(schemas: Schemas<P, S, E>) => ({
  [definition]: schemas,
})

export type Spec<P, S, E> = ReturnType<typeof make<P, S, E>>
export type Definitions = Readonly<Record<string, { readonly [definition]: object }>>

type Invoke<P, S, E> = (payload: P) => Effect.Effect<S, E>
type Method<P, S, E> = Omit<Contract<P, S, E>, "implement"> &
  Binding.Handle<
    "popup" | "content",
    Invoke<P, S, E>,
    Invoke<P, S, E | TransportError | ActionDefect>
  >
type Methods<D> = {
  readonly [K in keyof D]: D[K] extends Spec<infer P, infer S, infer E> ? Method<P, S, E> : never
}

type Handler<U extends Binding.Uses<"content">, D> =
  D extends Spec<infer P, infer S, infer E>
    ? {
        readonly uses: U
        readonly run: (values: Binding.Resolved<U, "content">, payload: P) => Effect.Effect<S, E>
      }
    : never

export class Table {
  constructor(
    readonly owner: Resource<ScriptRegistration>,
    readonly actions: Readonly<Record<string, Action<unknown, unknown, unknown>>>,
    readonly issue?: string,
  ) {}
}

function reference<P, S, E>(
  host: Resource<ScriptRegistration>,
  name: string,
  schemas: Schemas<P, S, E>,
) {
  const shared = contract(host)(name, schemas)
  const { id, rpc, file } = shared
  const ref = Binding.handle<
    "content" | "popup",
    Invoke<P, S, E>,
    Invoke<P, S, E | TransportError | ActionDefect>
  >((caller) =>
    caller === "popup"
      ? {
          id: `Client/${id}`,
          target: id,
          owner: shared.owner,
          permissions: ["activeTab", "scripting"],
          get:
            ({ tab }) =>
            (payload: P) =>
              invokeRemote(rpc, file, tab, payload),
        }
      : {
          id: `Local/${id}`,
          target: id,
          owner: host,
          localTo: host.id,
          get:
            ({ endpoints }) =>
            (payload: P) =>
              invokeLocal(rpc, endpoints, payload),
        },
  )
  return {
    reference: Object.assign(ref, { id, rpc, file, owner: shared.owner, host: host.id }),
    shared,
  }
}

export function methods<const D extends Definitions>(
  host: Resource<ScriptRegistration>,
  definitions: D,
) {
  const names = Object.keys(definitions)
  const actionsByName = Object.fromEntries(
    names.map((name) => {
      const spec = definitions[name]
      if (!validId(name) || name in host || name === "implement" || !spec || !(definition in spec))
        throw new Error(`Invalid action declaration: ${host.id}/${name}`)
      if ("from" in spec[definition])
        throw new Error(`Only a worker action can restrict callers: ${host.id}/${name}`)
      return [name, reference(host, name, spec[definition])]
    }),
  )

  function implement<const U extends { [K in keyof D]: Binding.Uses<"content"> }>(
    handlers: { [K in keyof U]: K extends keyof D ? Handler<U[K], D[K]> : never },
  ): Table {
    const actions: Record<string, Action<unknown, unknown, unknown>> = {}
    if (Object.keys(handlers).length !== names.length)
      return new Table(host, actions, `Expected exactly these actions: ${names.join(", ")}`)
    for (const name of names) {
      const method = actionsByName[name]?.shared
      const handler = handlers[name]
      if (
        !method ||
        !Object.hasOwn(handlers, name) ||
        !handler ||
        typeof handler.run !== "function" ||
        !handler.uses
      )
        return new Table(host, actions, `Invalid implementation of ${host.id}/${name}`)
      actions[method.id] = method.implement(
        Effect.map(
          Binding.resolve(handler.uses, "content"),
          (values) => (input: unknown) => handler.run(values, input),
        ),
      )
    }
    return new Table(host, actions)
  }
  const methods = Object.fromEntries(
    Object.entries(actionsByName).map(([key, method]) => [key, method.reference]),
  )
  return Object.assign(host, methods as Methods<D>, { implement })
}
