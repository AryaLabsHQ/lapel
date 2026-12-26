import { Effect } from "effect"
import type { Action } from "../action.ts"
import { clientCodec, type Endpoint } from "../protocol.ts"
import { type ActionDefect, dispatchContent, TransportError } from "./dispatch.ts"

/** A sibling reuses the installed endpoint and its codecs, without crossing documents. */
export function invokeLocal<P, S, E>(
  rpc: Action<P, S, E>["rpc"],
  endpoints: ReadonlyMap<string, Endpoint> | undefined,
  payload: P,
): Effect.Effect<S, E> {
  const run = Effect.gen(function* () {
    const endpoint = endpoints?.get(rpc._tag)
    if (!endpoint) return yield* Effect.die(new Error(`Missing endpoint: ${rpc._tag}`))
    const codec = clientCodec(rpc)
    const input = yield* codec.payload(payload).pipe(Effect.orDie)
    const reply = yield* endpoint.handle(input)
    switch (reply._tag) {
      case "Success":
        return yield* codec.success(reply.value).pipe(Effect.orDie)
      case "Failure":
        return yield* codec.failure(reply.error).pipe(Effect.orDie, Effect.flatMap(Effect.fail))
      case "Defect":
        return yield* Effect.die(new Error(reply.message))
    }
  })
  return globalThis.__LAPEL_TRACE__?.observe("binding", rpc._tag, run) ?? run
}

/** Use the popup's captured tab. A failed send or malformed reply may follow a side effect. */
export function invokeRemote<P, S, E>(
  rpc: Action<P, S, E>["rpc"],
  file: string,
  tab: Effect.Effect<number | undefined, unknown> | undefined,
  payload: P,
): Effect.Effect<S, E | ActionDefect | TransportError> {
  const run = Effect.gen(function* () {
    const action = rpc._tag
    if (!tab) return yield* new TransportError({ action, stage: "tab" })
    const tabId = yield* tab.pipe(
      Effect.mapError((cause) => new TransportError({ action, stage: "tab", cause })),
    )
    const codec = clientCodec(rpc)
    const input = yield* codec
      .payload(payload)
      .pipe(Effect.mapError((cause) => new TransportError({ action, stage: "request", cause })))
    const invalid = (cause: unknown) => new TransportError({ action, stage: "reply", cause })
    const result = yield* dispatchContent(tabId, { action, file }, input).pipe(
      Effect.catchTag("ActionFailure", (failure) =>
        codec.failure(failure.error).pipe(Effect.mapError(invalid), Effect.flatMap(Effect.fail)),
      ),
    )
    return yield* codec.success(result).pipe(Effect.mapError(invalid))
  })
  return globalThis.__LAPEL_TRACE__?.observe("binding", rpc._tag, run) ?? run
}
