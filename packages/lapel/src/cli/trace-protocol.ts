import * as Schema from "effect/Schema"

// Only the local dev build imports this protocol into the browser. Never use
// the full Effect UI log or a thrown error as a wire value.
export const tracePrefix = "lapel:dev:1:"
export const TraceId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/))
export const Revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const Id = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]*(\/[A-Za-z][A-Za-z0-9_-]*)*$/),
)

export const Reason = Schema.Literals([
  "Missing",
  "Malformed",
  "UnsupportedVersion",
  "ReadFailed",
  "WriteFailed",
  "EncodeFailed",
  "InsecureContext",
  "Unfocused",
  "Unavailable",
  "tab",
  "request",
  "inject",
  "document",
  "send",
  "reply",
  "Defect",
  "Interrupted",
  "Failure",
])

export const TraceContext = Schema.Struct({
  host: Schema.Literals(["worker", "content", "popup"]),
  revision: Revision,
})
export type TraceContext = typeof TraceContext.Type

export const TraceEvent = Schema.Struct({
  ...TraceContext.fields,
  trace: TraceId,
  id: Id,
  kind: Schema.Literals(["command", "binding", "rpc", "action", "message"]),
  event: Schema.Literals(["input", "started", "attempt", "ok", "failed", "message", "settled"]),
  root: Schema.optionalKey(Schema.Literal(true)),
  reason: Schema.optionalKey(Reason),
  saved: Schema.optionalKey(Schema.Boolean),
})
export type TraceEvent = typeof TraceEvent.Type
export const TraceReport = Schema.Struct({
  trace: TraceId,
  revision: Revision,
  events: Schema.Array(TraceEvent),
  truncated: Schema.Boolean,
})
export type TraceReport = typeof TraceReport.Type
