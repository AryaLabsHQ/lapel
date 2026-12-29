import * as Schema from "effect/Schema"

// Only the local dev build imports this protocol into the browser. Never use
// the full Effect UI log or a thrown error as a wire value.
export const tracePrefix = "lapel:dev:1:"
export const maxTraceEvents = 256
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
  host: Schema.Literals(["worker", "content", "popup", "newtab"]),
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
}).check(
  Schema.makeFilter(({ event, kind, id, root, reason, saved }) => {
    if (root && event !== "started") return false
    if ((event === "failed") !== (reason !== undefined)) return false
    if (saved !== undefined && event !== "message") return false
    switch (kind) {
      case "command":
        return event === "started" ? root === true : event === "failed" || event === "settled"
      case "message":
        return event === "input" || event === "message"
      case "action":
      case "rpc":
      case "binding":
        if (event === "attempt") return kind === "binding" && id === "Clipboard/write"
        return event === "started" || event === "ok" || event === "failed"
    }
  }),
)
export type TraceEvent = typeof TraceEvent.Type
export const TraceReport = Schema.Struct({
  trace: TraceId,
  revision: Revision,
  events: Schema.Array(TraceEvent).check(Schema.isMaxLength(maxTraceEvents)),
  truncated: Schema.Boolean,
}).check(
  Schema.makeFilter(({ trace, revision, events }) => {
    const roots = events.filter((e) => e.root)
    return (
      roots.length === 1 &&
      roots[0]?.revision === revision &&
      events.every((e) => e.trace === trace)
    )
  }),
)
export type TraceReport = typeof TraceReport.Type
