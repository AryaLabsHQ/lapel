import { Cause, Context, Effect, Exit, Fiber, Option, Schema, Tracer } from "effect"
import type { MessageLog } from "effect/ui"
import {
  Reason,
  type TraceContext,
  TraceEvent,
  TraceId,
  tracePrefix,
} from "../cli/trace-protocol.ts"
import { type Reply, Request } from "../protocol.ts"

const Envelope = Schema.TaggedStruct("lapel/DevRequest", { trace: TraceId, request: Request })
const receive = Schema.decodeUnknownOption(Envelope, { onExcessProperty: "error" })
const valid = Schema.is(TraceEvent)
const knownReason = Schema.is(Reason)
const current = Context.Reference<string | undefined>("lapel/dev/trace", {
  defaultValue: () => undefined,
})

function reason(error: unknown): typeof Reason.Type {
  try {
    return declaredReason(error)
  } catch {
    // A user failure can be an object whose properties throw.
    return "Failure"
  }
}

function declaredReason(error: unknown): typeof Reason.Type {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    if (error._tag === "TransportError" && "stage" in error && knownReason(error.stage))
      return error.stage
    if (
      (error._tag === "StorageError" || error._tag === "ClipboardError") &&
      "reason" in error &&
      knownReason(error.reason)
    )
      return error.reason
    if (error._tag === "ActionDefect") return "Defect"
  }
  return "Failure"
}

function failed(cause: Cause.Cause<unknown>) {
  if (Cause.hasDies(cause)) return "Defect"
  if (Cause.hasInterruptsOnly(cause)) return "Interrupted"
  return reason(Option.getOrUndefined(Cause.findErrorOption(cause)))
}

const newTrace = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("")
type Detail = Omit<TraceEvent, keyof TraceContext>

export function consoleTrace(nonce = "") {
  return (event: TraceContext | TraceEvent) =>
    console.debug(tracePrefix + nonce + JSON.stringify(event))
}

export function installTrace(
  context: TraceContext,
  commands: readonly string[] = [],
  logService?: typeof MessageLog.MessageLog,
  output = consoleTrace(),
) {
  const active = new Map<string, string>()
  const send = (event: TraceContext | TraceEvent) => {
    try {
      output(event)
    } catch {
      // Losing a dev observation must not turn a completed write into a failure.
    }
  }
  send(context)
  const emit = (detail: Detail) => {
    const event = { ...context, ...detail }
    if (valid(event)) send(event)
  }
  const traceId = Effect.gen(function* () {
    const inherited = yield* current
    if (inherited) return inherited
    let span = Option.getOrUndefined(yield* Effect.serviceOption(Tracer.ParentSpan))
    while (span) {
      const trace = active.get(span.spanId)
      if (trace) return trace
      span = span._tag === "Span" ? Option.getOrUndefined(span.parent) : undefined
    }
    return undefined
  })
  function observe<A, E, R>(kind: "binding" | "rpc", id: string, effect: Effect.Effect<A, E, R>) {
    return Effect.gen(function* () {
      const inherited = yield* traceId
      const trace = inherited ?? newTrace()
      emit({ trace, id, kind, event: "started", ...(!inherited && { root: true as const }) })
      return yield* effect.pipe(
        Effect.provideService(current, trace),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) emit({ trace, id, kind, event: "ok" })
            else emit({ trace, id, kind, event: "failed", reason: failed(exit.cause) })
          }),
        ),
      )
    })
  }
  function action(parent: string | undefined, id: string, effect: Effect.Effect<Reply>) {
    // A static Safari invocation cannot carry the worker's per-call trace id.
    const trace = parent ?? newTrace()
    const detail = { trace, id, kind: "action" } as const
    return Effect.sync(() =>
      emit({ ...detail, event: "started", ...(!parent && { root: true as const }) }),
    ).pipe(
      Effect.andThen(effect),
      Effect.provideService(current, trace),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) emit({ ...detail, event: "failed", reason: failed(exit.cause) })
          else if (exit.value._tag === "Success") emit({ ...detail, event: "ok" })
          else
            emit({
              ...detail,
              event: "failed",
              reason: exit.value._tag === "Defect" ? "Defect" : reason(exit.value.error),
            })
        }),
      ),
    )
  }
  return {
    observe,
    receive,
    action,
    binding:
      <Args extends readonly unknown[], A, E, R>(
        id: string,
        run: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) =>
        observe("binding", id, run(...args)),
    clipboardAttempt() {
      const fiber = Fiber.getCurrent()
      const trace = fiber && Context.get(fiber.context, current)
      if (trace) emit({ trace, kind: "binding", id: "Clipboard/write", event: "attempt" })
    },
    request: (request: Request) =>
      Effect.map(traceId, (trace) => Envelope.make({ trace: trace ?? newTrace(), request })),
    popup: <A, E, R>(run: Effect.Effect<A, E, R>) =>
      logService ? Effect.provideService(run, logService, commandLog(emit, commands, active)) : run,
  }
}

// Keep only declared message tags, never MessageLog entries, models, payloads,
// thrown values, shortcut labels, or application-defined failure text.
function commandLog(
  emit: (detail: Detail) => void,
  commands: readonly string[],
  active: Map<string, string>,
): MessageLog.MessageLog {
  const inputs = new Map<number, string>()
  const issued = new Map<string, { trace: string; id: string; span: string }>()
  const key = (issue: MessageLog.Issued) => `${issue.seq}/${issue.index}`
  function record(entry: MessageLog.Entry) {
    if (entry._tag === "Update") {
      const { source, component, message } = entry
      if (
        typeof message !== "object" ||
        !message ||
        !("_tag" in message) ||
        typeof message._tag !== "string"
      )
        return
      const schema = component.message
      if (!("cases" in schema) || !schema.cases || !Object.hasOwn(schema.cases, message._tag))
        return
      if (entry.commands.length) {
        if (inputs.size >= 128) {
          const [first] = inputs.keys()
          if (first !== undefined) inputs.delete(first)
        }
        inputs.set(entry.seq, message._tag)
      }
      if (source._tag === "Command") {
        const run = issued.get(key(source.issued))
        if (run)
          emit({
            trace: run.trace,
            kind: "message",
            event: "message",
            id: message._tag,
            ...("saved" in message && typeof message.saved === "boolean"
              ? { saved: message.saved }
              : {}),
          })
      }
    } else if (entry._tag === "CommandStarted" && commands.includes(entry.name)) {
      const trace = newTrace()
      active.set(entry.spanId, trace)
      issued.set(key(entry.issued), { trace, id: entry.name, span: entry.spanId })
      const tag = inputs.get(entry.issued.seq)
      if (tag) emit({ trace, kind: "message", event: "input", id: tag })
      emit({ trace, kind: "command", event: "started", id: entry.name, root: true })
    } else if (
      (entry._tag === "CommandEnded" ||
        entry._tag === "CommandInterrupted" ||
        entry._tag === "Failed") &&
      entry.issued
    ) {
      const run = issued.get(key(entry.issued))
      if (!run) return
      const { trace, id, span } = run
      active.delete(span)
      issued.delete(key(entry.issued))
      if (entry._tag === "CommandEnded") emit({ trace, id, kind: "command", event: "settled" })
      else
        emit({
          trace,
          id,
          kind: "command",
          event: "failed",
          reason: entry._tag === "Failed" ? "Defect" : "Interrupted",
        })
    }
  }
  return {
    enabled: true,
    record(entry) {
      try {
        record(entry)
      } catch {
        /* Effect UI's synchronous log must never throw. */
      }
    },
  }
}
