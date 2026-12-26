import { type Effect, Schema } from "effect"
import type { Action } from "./action.ts"
import type { installTrace } from "./browser/trace.ts"

declare global {
  // Replaced with undefined at bundle time outside of dev.
  var __LAPEL_TRACE__: ReturnType<typeof installTrace> | undefined
}

/** Chrome uses JSON messaging. Void crosses this boundary as null. */
export const Reply = Schema.TaggedUnion({
  Success: { value: Schema.Json },
  Failure: { error: Schema.Json },
  Defect: { message: Schema.String },
})

export type Reply = typeof Reply.Type

export interface Endpoint {
  readonly id: string
  readonly handle: (payload: unknown) => Effect.Effect<Reply>
}

export const Request = Schema.TaggedStruct("lapel/Action", {
  action: Schema.String,
  payload: Schema.Json,
})
export type Request = typeof Request.Type

/** Both same-document and popup clients consume the decoded side of the RPC. */
export function clientCodec<P, S, E>(rpc: Action<P, S, E>["rpc"]) {
  const strict = { onExcessProperty: "error" } as const
  return {
    payload: Schema.encodeEffect(Schema.toCodecJson(rpc.payloadSchema), strict),
    success: Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.successSchema), strict),
    failure: Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.errorSchema), strict),
  }
}
