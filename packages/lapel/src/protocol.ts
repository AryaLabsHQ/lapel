import { type Effect, Schema } from "effect"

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
