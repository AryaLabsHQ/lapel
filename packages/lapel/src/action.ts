import { Effect, Schema } from "effect"
import { Rpc } from "effect/rpc"
import { Bindings, define, discover } from "./binding.ts"
import type { ScriptRegistration } from "./chrome/manifest.ts"
import { clientCodec, type Endpoint, Reply } from "./protocol.ts"
import { type Resource, make as resource } from "./resource.ts"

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
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema))
  const success = Schema.encodeEffect(Schema.toCodecJson(rpc.successSchema))
  const failure = Schema.encodeEffect(Schema.toCodecJson(rpc.errorSchema))
  // Only a valid invocation can initialize the host. Cache setup, never a handler's result.
  const acquire = Effect.runSync(
    Effect.cached(
      Effect.provideService(setup, Bindings, {
        mode: "live",
        host: "content",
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

interface Schemas<P, S, E> {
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
    const codec = clientCodec(target.rpc)
    return define(`Local/${target.id}`, {
      owner: target,
      hosts: ["content"],
      localTo: target.contract.host,
      run: (payload: P): Effect.Effect<S, E> =>
        Effect.gen(function* () {
          const endpoint = access.mode === "live" && access.endpoints?.get(target.id)
          if (!endpoint) return yield* Effect.die(new Error(`Missing endpoint: ${target.id}`))
          const input = yield* codec.payload(payload).pipe(Effect.orDie)
          const reply = yield* endpoint.handle(input)
          switch (reply._tag) {
            case "Success":
              return yield* codec.success(reply.value).pipe(Effect.orDie)
            case "Failure":
              return yield* codec
                .failure(reply.error)
                .pipe(Effect.orDie, Effect.flatMap(Effect.fail))
            case "Defect":
              return yield* Effect.die(new Error(reply.message))
          }
        }),
    })
  })
