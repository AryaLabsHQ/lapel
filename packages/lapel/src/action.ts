import { Effect, Schema } from "effect"
import { Rpc } from "effect/rpc"
import { Bindings, discover } from "./binding.ts"
import type { ScriptRegistration } from "./chrome/manifest.ts"
import { type Endpoint, Reply } from "./protocol.ts"
import { type Resource, make as resource } from "./resource.ts"

type Codec<A> = Schema.Codec<A, unknown>

export interface Reference {
  readonly id: string
  readonly file: string
}

export interface Action<P, S, E> extends Resource<Reference> {
  readonly rpc: Rpc.Rpc<string, Codec<P>, Codec<S>, Codec<E>>
  readonly endpoint: (allowed: readonly string[]) => Endpoint
}

type Setup<P, S, E> = Effect.Effect<(input: P) => Effect.Effect<S, E>, never, Bindings>

const defect = (message: string) => Reply.cases.Defect.make({ message })

function endpointFor<P, S, E>(
  rpc: Rpc.Rpc<string, Codec<P>, Codec<S>, Codec<E>>,
  setup: Setup<P, S, E>,
  allowed: readonly string[],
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

export const on =
  (host: Resource<ScriptRegistration>) =>
  <P = void, S = void, E = never>(
    name: string,
    schemas: {
      readonly payload?: Codec<P>
      readonly success?: Codec<S>
      readonly error?: Codec<E>
    },
    setup: Setup<NoInfer<P>, NoInfer<S>, NoInfer<E>>,
  ): Action<P, S, E> => {
    const id = `${host.id}/${name}`
    const rpc = Rpc.make(id, schemas)
    const node: Resource<Reference> = resource(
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
      endpoint: (allowed: readonly string[]) => endpointFor(rpc, setup, allowed),
    })
  }
