import { Data, Effect, Schema } from "effect"
import type { CommandPlan } from "../plan.ts"
import { Reply, Request } from "../protocol.ts"
import { api } from "./platform.ts"

export class TransportError extends Data.TaggedError("TransportError")<{
  action: string
  stage: "tab" | "request" | "inject" | "document" | "send" | "reply"
  cause?: unknown
}> {}

export class ActionFailure extends Data.TaggedError("ActionFailure")<{
  action: string
  error: Schema.Json
}> {}

export class ActionDefect extends Data.TaggedError("ActionDefect")<{
  action: string
  message: string
}> {}

const decodeReply = Schema.decodeUnknownEffect(Reply, { onExcessProperty: "error" })

/** The second script has already started the action. Only collect its reply. */
export type DirectInvocation = (action: string, result: unknown) => Schema.Json | undefined

/** Accepts encoded action input. Callers decode the success or failure with the action schema. */
export const dispatchContent = Effect.fn("Lapel.dispatchContent")(
  function* (
    tabId: number | undefined,
    { action, file, invocation }: Pick<CommandPlan, "action" | "file" | "invocation">,
    payload: Schema.Json,
    frameId = 0,
    direct?: DirectInvocation,
  ) {
    if (tabId === undefined || tabId < 0 || !Number.isInteger(tabId)) {
      return yield* new TransportError({ action, stage: "tab" })
    }

    if (!Number.isInteger(frameId) || frameId < 0) {
      return yield* new TransportError({ action, stage: "document" })
    }
    if (direct ? !invocation || payload !== null : invocation !== undefined) {
      return yield* new TransportError({ action, stage: "request" })
    }
    const request = yield* Request.makeEffect({ action, payload }).pipe(
      Effect.mapError((cause) => new TransportError({ action, stage: "request", cause })),
    )
    const files = invocation ? [file, invocation] : [file]
    const results = yield* Effect.tryPromise({
      try: () =>
        api().scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          files,
          world: "ISOLATED",
        }),
      catch: (cause) => new TransportError({ action, stage: "inject", cause }),
    })
    if (!Array.isArray(results) || results.length !== files.length) {
      return yield* new TransportError({ action, stage: "document" })
    }
    const documentId = results[0]?.documentId
    for (const injected of results) {
      // Firefox resolves injections that threw, even when the thrown value was undefined.
      if (injected && Object.hasOwn(injected, "error")) {
        return yield* new TransportError({ action, stage: "inject", cause: injected.error })
      }
      // A tab or frame ID can survive navigation. Never fall back to either address.
      if (injected?.frameId !== frameId || injected.documentId !== documentId) {
        return yield* new TransportError({ action, stage: "document" })
      }
    }
    if (typeof documentId !== "string" || !documentId) {
      return yield* new TransportError({ action, stage: "document" })
    }

    const wire = direct
      ? direct(action, results.at(-1)?.result)
      : globalThis.__LAPEL_TRACE__
        ? yield* globalThis.__LAPEL_TRACE__.request(request)
        : request
    if (wire === undefined) return yield* new TransportError({ action, stage: "reply" })
    const response = yield* Effect.tryPromise({
      try: () => api().tabs.sendMessage(tabId, wire, { documentId }),
      catch: (cause) => new TransportError({ action, stage: "send", cause }),
    })
    const reply = yield* decodeReply(response).pipe(
      Effect.mapError((cause) => new TransportError({ action, stage: "reply", cause })),
    )
    switch (reply._tag) {
      case "Success":
        return reply.value
      case "Failure":
        return yield* new ActionFailure({ action, error: reply.error })
      case "Defect":
        return yield* new ActionDefect({ action, message: reply.message })
    }
  },
  (run, _tabId, route) => globalThis.__LAPEL_TRACE__?.observe("rpc", route.action, run) ?? run,
)
