import { Effect, type Scope } from "effect"
import * as Binding from "../binding.ts"
import type { WorkerPermission } from "../capability.ts"
import type { Sender } from "./channel.ts"

/** Chrome supplies this metadata for this dispatch, independently of the action payload. */
export const sender = Binding.handle<"worker", Sender>(() => ({
  id: "Sender",
  hosts: ["worker"],
  get: (access) => {
    if (!access.sender) throw new Error("Sender is only available in a worker action")
    return access.sender
  },
}))

interface NavigationDetails {
  readonly documentLifecycle: "prerender" | "active" | "cached" | "pending_deletion"
  readonly frameId: number
  readonly frameType: "outermost_frame" | "fenced_frame" | "sub_frame"
  readonly parentDocumentId?: string
  readonly parentFrameId: number
  readonly processId: number
  readonly tabId: number
  readonly timeStamp: number
  readonly url: string
}

interface Transition extends NavigationDetails {
  readonly documentId: string
  readonly transitionType: string
  readonly transitionQualifiers: readonly string[]
}

interface Debuggee {
  readonly tabId?: number
  readonly targetId?: string
  readonly extensionId?: string
}

interface ChromeEvent<Args extends unknown[]> {
  addListener(listener: (...args: Args) => void): void
  removeListener(listener: (...args: Args) => void): void
}

declare const chrome: {
  webNavigation: {
    onBeforeNavigate: ChromeEvent<[NavigationDetails]>
    onCommitted: ChromeEvent<[Transition]>
    onHistoryStateUpdated: ChromeEvent<[Transition]>
  }
  tabs: {
    onRemoved: ChromeEvent<[number, { windowId: number; isWindowClosing: boolean }]>
  }
  debugger: {
    onDetach: ChromeEvent<[Debuggee, "canceled_by_user" | "target_closed"]>
    onEvent: ChromeEvent<[Debuggee & { readonly sessionId?: string }, string, object?]>
  }
}

export interface EventSource<A> {
  readonly name: string
  readonly permissions: readonly WorkerPermission[]
  readonly listen: (emit: (event: A) => void) => Effect.Effect<void, never, Scope.Scope>
}

function source<Args extends unknown[], A>(
  name: string,
  permissions: readonly WorkerPermission[],
  get: () => ChromeEvent<Args>,
  project: (...args: Args) => A,
): EventSource<A> {
  return {
    name,
    permissions,
    listen: (emit) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const event = get()
          const listener = (...args: Args) => emit(project(...args))
          event.addListener(listener)
          return () => event.removeListener(listener)
        }),
        (remove) => Effect.sync(remove),
      ).pipe(Effect.asVoid),
  }
}

export const Navigation = {
  beforeNavigate: source(
    "webNavigation.onBeforeNavigate",
    ["webNavigation"],
    () => chrome.webNavigation.onBeforeNavigate,
    (details) => details,
  ),
  committed: source(
    "webNavigation.onCommitted",
    ["webNavigation"],
    () => chrome.webNavigation.onCommitted,
    (details) => details,
  ),
  historyChanged: source(
    "webNavigation.onHistoryStateUpdated",
    ["webNavigation"],
    () => chrome.webNavigation.onHistoryStateUpdated,
    (details) => details,
  ),
}

export const Tabs = {
  removed: source(
    "tabs.onRemoved",
    [],
    () => chrome.tabs.onRemoved,
    (tabId, details) => ({ tabId, ...details }),
  ),
}

export const Debugger = {
  detached: source(
    "debugger.onDetach",
    ["debugger"],
    () => chrome.debugger.onDetach,
    (source, reason) => ({ source, reason }),
  ),
  event: source(
    "debugger.onEvent",
    ["debugger"],
    () => chrome.debugger.onEvent,
    (source, method, params) => ({ source, method, params }),
  ),
}

const sources = new Set<unknown>([
  ...Object.values(Navigation),
  ...Object.values(Tabs),
  ...Object.values(Debugger),
])

export const isEventSource = (value: unknown): value is EventSource<unknown> => sources.has(value)
