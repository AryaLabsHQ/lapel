import * as Schema from "effect/Schema"
import { TraceContext, TraceEvent } from "../trace-protocol.ts"

export const SafariObservation = Schema.TaggedStruct("lapel/SafariObservation", {
  time: Schema.Finite,
  data: Schema.Union([TraceEvent, TraceContext]),
})

export const decodeObservation = Schema.decodeUnknownOption(SafariObservation, {
  onExcessProperty: "error",
})

export const ivBytes = 12
