import { Effect, Exit, FiberSet, Option, Schema } from "effect"
import type { Action } from "../action.ts"
import { ActionDefect, TransportError } from "../browser/dispatch.ts"
import { clientCodec, Reply } from "../protocol.ts"
import type { Resource } from "../resource.ts"
import { validMatches } from "./matches.ts"

/** Chrome supplies this metadata separately from the untrusted message. */
export interface Sender {
  readonly id?: string
  readonly url?: string
  readonly origin?: string
  readonly frameId?: number
  readonly documentId?: string
  readonly documentLifecycle?: string
  readonly tab?: {
    readonly id?: number
    readonly url?: string
    readonly incognito?: boolean
    readonly windowId?: number
    readonly active?: boolean
  }
}

export type Target = { readonly tabId: number } & (
  | { readonly frameId: number; readonly documentId?: never }
  | { readonly documentId: string; readonly frameId?: never }
)

interface Identity {
  readonly id: string
  getManifest(): { action?: { default_popup?: string }; background?: { service_worker?: string } }
  getURL(path: string): string
}

type Listener = (
  message: unknown,
  sender: Sender,
  respond: (reply: Reply) => void,
) => true | undefined
declare const chrome: {
  runtime: Identity & {
    onMessage: { addListener(listener: Listener): void; removeListener(listener: Listener): void }
    sendMessage(request: WorkerRequest): Promise<unknown>
  }
  tabs: {
    sendMessage(
      tabId: number,
      request: typeof ScriptRequest.Type,
      options: { frameId: number } | { documentId: string },
    ): Promise<unknown>
  }
}

const strict = { onExcessProperty: "error" } as const
const fields = { action: Schema.String, payload: Schema.Json }
const WorkerRequest = Schema.TaggedStruct("lapel/Worker", fields)
const ScriptRequest = Schema.TaggedStruct("lapel/Script", fields)
export type WorkerRequest = typeof WorkerRequest.Type
export type WorkerExchange = (request: WorkerRequest) => Effect.Effect<unknown, unknown>
type Rpc<P, S, E> = Action<P, S, E>["rpc"]
const decodeReply = Schema.decodeUnknownEffect(Reply, strict)
const defectMessage = "Action execution or encoding failed"
const defect = () => Reply.cases.Defect.make({ message: defectMessage })

// Neither parse errors nor Chrome failures are safe to surface. They can contain
// the original payload, an unexpected response, or URLs with credentials.
function invoke<P, S, E>(
  rpc: Rpc<P, S, E>,
  payload: P,
  send: (input: Schema.Json) => Effect.Effect<unknown, unknown>,
): Effect.Effect<S, E | TransportError | ActionDefect> {
  const action = rpc._tag
  const checked = <A>(stage: TransportError["stage"], task: () => Effect.Effect<A, unknown>) =>
    Effect.suspend(task).pipe(
      Effect.catchCause(() => Effect.fail(new TransportError({ action, stage }))),
    )
  const run = Effect.gen(function* () {
    const codec = yield* checked("request", () => Effect.succeed(clientCodec(rpc)))
    const input = yield* checked("request", () => codec.payload(payload))
    const response = yield* checked("send", () => send(input))
    const reply = yield* checked("reply", () => decodeReply(response))
    switch (reply._tag) {
      case "Success":
        return yield* checked("reply", () => codec.success(reply.value))
      case "Failure":
        return yield* Effect.fail(yield* checked("reply", () => codec.failure(reply.error)))
      case "Defect":
        return yield* new ActionDefect({ action, message: defectMessage })
    }
  })
  return globalThis.__LAPEL_TRACE__?.observe("rpc", action, run) ?? run
}

export function invokeWorker<P, S, E>(
  rpc: Rpc<P, S, E>,
  payload: P,
  exchange: WorkerExchange = (request) => Effect.promise(() => chrome.runtime.sendMessage(request)),
) {
  return invoke(rpc, payload, (input) =>
    exchange(WorkerRequest.make({ action: rpc._tag, payload: input })),
  )
}

const index = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const isIndex = Schema.is(index)
const documentId = Schema.NonEmptyString.check(Schema.isTrimmed())
const decodeTarget = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ tabId: index, frameId: index }),
    Schema.Struct({ tabId: index, documentId }),
  ]),
  strict,
)

/** Address a single already-running script. Never inject, retarget or retry. */
export function invokeScript<P, S, E>(rpc: Rpc<P, S, E>, target: Target, payload: P) {
  return Effect.gen(function* () {
    const address = yield* Effect.try({
      try: () => {
        const decoded = decodeTarget(target)
        if (Option.isSome(decoded)) return decoded.value
        return isIndex(target?.tabId) ? ("document" as const) : ("tab" as const)
      },
      catch: () => new TransportError({ action: rpc._tag, stage: "document" }),
    })
    if (typeof address === "string")
      return yield* new TransportError({ action: rpc._tag, stage: address })
    const { tabId, ...options } = address
    return yield* invoke(rpc, payload, (input) =>
      Effect.promise(() =>
        chrome.tabs.sendMessage(
          tabId,
          ScriptRequest.make({ action: rpc._tag, payload: input }),
          options,
        ),
      ),
    )
  })
}

export interface Route<R = never> {
  readonly id: string
  readonly from: readonly Resource<unknown>[]
  readonly accept: (payload: unknown, sender: Sender) => Effect.Effect<Reply, never, R> | undefined
}

export function route<P, S, E, R = never>(
  rpc: Rpc<P, S, E>,
  run: (input: P, sender: Sender) => Effect.Effect<S, E, R>,
  authorize?: (sender: Sender, input: P) => boolean,
  from: readonly Resource<unknown>[] = [],
): Route<R> {
  const decode = Schema.decodeUnknownOption(Schema.toCodecJson(rpc.payloadSchema), strict)
  const success = Schema.encodeEffect(Schema.toCodecJson(rpc.successSchema), strict)
  const failure = Schema.encodeEffect(Schema.toCodecJson(rpc.errorSchema), strict)
  return {
    id: rpc._tag,
    from,
    accept(payload, sender) {
      const input = decode(payload)
      if (Option.isNone(input) || (authorize && authorize(sender, input.value) !== true)) return
      return Effect.suspend(() => run(input.value, sender)).pipe(
        Effect.matchEffect({
          onSuccess: (value) =>
            success(value).pipe(Effect.map((value) => Reply.cases.Success.make({ value }))),
          onFailure: (error) =>
            failure(error).pipe(Effect.map((error) => Reply.cases.Failure.make({ error }))),
        }),
        Effect.catchCause(() => Effect.succeed(defect())),
      )
    },
  }
}

// Match the path and query, excluding the fragment. Only '*' is special.
function matchesPath(pattern: string, path: string) {
  // Chrome also injects /guide/* on /guide. The comparison includes the
  // query, so this exception does not apply to /guide?query or /guidebook.
  if (pattern === `${path}/*`) return true
  const parts = pattern.split("*")
  if (parts.length === 1) return pattern === path
  const first = parts.shift() ?? ""
  const last = parts.pop() ?? ""
  if (!path.startsWith(first) || !path.endsWith(last)) return false
  let offset = first.length
  for (const part of parts) {
    const start = path.indexOf(part, offset)
    if (start < 0) return false
    offset = start + part.length
  }
  return offset <= path.length - last.length
}

function matchesPage(patterns: readonly string[], page: URL) {
  if (page.protocol !== "http:" && page.protocol !== "https:") return false
  // URL.search drops the '?' of an empty query. Chrome keeps it when matching.
  const search = page.search || (page.href.split("#", 1)[0]?.endsWith("?") ? "?" : "")
  return patterns.some((pattern) => {
    const scheme = pattern.indexOf("://")
    const slash = pattern.indexOf("/", scheme + 3)
    if (pattern[0] !== "*" && pattern.slice(0, scheme + 1) !== page.protocol) return false
    const host = pattern.slice(scheme + 3, slash).toLowerCase()
    if (host.startsWith("*.")) {
      if (page.hostname !== host.slice(2) && !page.hostname.endsWith(host.slice(1))) return false
    } else if (page.hostname !== host) return false
    return matchesPath(pattern.slice(slash), page.pathname + search)
  })
}

function allowed(caller: Resource<unknown>, sender: Sender, runtime: Identity) {
  const { url, origin, tab, frameId } = sender
  if (!url) return false
  if (caller.type === "Browser.Popup") {
    const path = runtime.getManifest().action?.default_popup
    return (
      !!path &&
      url === runtime.getURL(path) &&
      (frameId === undefined || frameId === 0) &&
      (origin === undefined || origin === `chrome-extension://${runtime.id}`) &&
      (tab?.url === undefined || tab.url === url)
    )
  }
  if (
    caller.type !== "Browser.ContentScript" ||
    !("matches" in caller) ||
    !validMatches(caller.matches) ||
    frameId !== 0 ||
    !isIndex(tab?.id) ||
    typeof tab?.incognito !== "boolean"
  )
    return false
  const loaded = new URL(url)
  if ((origin !== undefined && origin !== loaded.origin) || !matchesPage(caller.matches, loaded))
    return false
  // Chrome can withhold tab.url without host permissions. A policy requiring
  // the current route must check that it is present, even after same-site navigation.
  if (tab.url === undefined) return true
  const current = new URL(tab.url)
  return loaded.origin === current.origin && matchesPage(caller.matches, current)
}

const decodeWorker = Schema.decodeUnknownOption(WorkerRequest, strict)
const decodeScript = Schema.decodeUnknownOption(ScriptRequest, strict)

/** Perform synchronous validation before claiming Chrome's shared reply channel. */
export function acceptWorker<R>(
  routes: readonly Route<R>[],
  message: unknown,
  sender: Sender,
  runtime: Identity,
) {
  try {
    if (!runtime.id || sender.id !== runtime.id) return
    const request = decodeWorker(message)
    if (Option.isNone(request)) return
    const route = routes.find((r) => r.id === request.value.action)
    if (!route?.from.some((caller) => allowed(caller, sender, runtime))) return
    return route.accept(request.value.payload, sender)
  } catch {
    // A throwing decoder, authorization policy or invalidated context cannot authorize a request.
    return
  }
}

function acceptScript<R>(
  routes: readonly Route<R>[],
  message: unknown,
  sender: Sender,
  runtime: Identity,
  matches: readonly string[],
) {
  try {
    if (
      !runtime.id ||
      sender.id !== runtime.id ||
      sender.tab ||
      sender.frameId !== undefined ||
      sender.documentId !== undefined
    )
      return
    const request = decodeScript(message)
    if (Option.isNone(request)) return
    const worker = runtime.getManifest().background?.service_worker
    if (
      !worker ||
      (sender.url !== undefined && sender.url !== runtime.getURL(worker)) ||
      (sender.origin !== undefined && sender.origin !== `chrome-extension://${runtime.id}`) ||
      !matchesPage(matches, new URL(globalThis.location.href))
    )
      return
    return routes.find((r) => r.id === request.value.action)?.accept(request.value.payload, sender)
  } catch {
    return
  }
}

function listen<R>(
  accept: (
    message: unknown,
    sender: Sender,
    runtime: Identity,
  ) => Effect.Effect<Reply, never, R> | undefined,
) {
  return Effect.gen(function* () {
    const fork = yield* FiberSet.makeRuntime<R>()
    const runtime = chrome.runtime
    let active = true
    const listener: Listener = (message, sender, respond) => {
      if (!active) return
      const task = accept(message, sender, runtime)
      if (!task) return
      fork(task).addObserver((exit) => {
        try {
          respond(Exit.isSuccess(exit) ? exit.value : defect())
        } catch {
          // The sending document may already be gone. The action has run.
        }
      })
      return true
    }
    runtime.onMessage.addListener(listener)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = false
        try {
          runtime.onMessage.removeListener(listener)
        } catch {
          // Chrome can invalidate the isolated world before cleanup.
        }
      }),
    )
  })
}

export const listenWorker = <R>(routes: readonly Route<R>[]) =>
  listen((message, sender, runtime) => acceptWorker(routes, message, sender, runtime))

export const listenScript = <R>(routes: readonly Route<R>[], matches: readonly string[]) =>
  listen((message, sender, runtime) => acceptScript(routes, message, sender, runtime, matches))
