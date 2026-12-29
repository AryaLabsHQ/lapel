import { Effect, Queue, type Scope, Stream } from "effect"
import * as Binding from "../binding.ts"
import { api } from "../browser/platform.ts"
import { hasRuntime } from "../browser/startup.ts"
import type { Activation } from "./activation.ts"

export interface ContentContext {
  /** Check inside callbacks and after awaits. A revoked runtime closes the automatic script. */
  readonly active: () => boolean
  /** Treat an unavailable private browsing flag as private. */
  readonly incognito: boolean
}

export const context = Binding.handle<"content", ContentContext>(() => ({
  id: "ContentContext",
  hosts: ["content"],
  requires: "serviceWorker",
  get: ({ content }) => {
    const active = content?.active ?? hasRuntime
    return { active, incognito: !active() || api().extension?.inIncognitoContext !== false }
  },
}))

const values = new WeakMap<object, Binding.Handle<"content", unknown>>()

/** What this script's activation passed to `start`. Available only in the script that declares it. */
export function activated<A>(activation: Activation<A>): Binding.Handle<"content", A> {
  const handle =
    values.get(activation) ??
    Binding.handle<"content", unknown>(() => ({
      id: "Activation",
      hosts: ["content"],
      activation,
      get: ({ content }) => {
        if (!content?.activation) throw new Error("This script started without its activation")
        return content.activation.value
      },
    }))
  values.set(activation, handle)
  // Planning matched the handle to the activation whose start supplied the value.
  return handle as Binding.Handle<"content", A>
}

/** The part of the Navigation API used here. TypeScript 5.9's DOM library does not declare it. */
interface Navigate extends Event {
  readonly destination: { readonly url: string; readonly sameDocument: boolean }
  readonly signal: AbortSignal
  readonly downloadRequest: string | null
}

interface Navigations {
  addEventListener(
    type: "navigate",
    listener: (event: Navigate) => void,
    options: AddEventListenerOptions,
  ): void
  addEventListener(
    type: "currententrychange" | "navigatesuccess" | "navigateerror",
    listener: (event: Event) => void,
    options: AddEventListenerOptions,
  ): void
}

interface Observer {
  /**
   * Snapshot the old page synchronously, even for a link the site may intercept.
   * A request can leave the document unchanged without any follow-up notification.
   * Without a navigate event this runs at the first observed URL change.
   */
  readonly intent?: (destination: string) => void
  /**
   * Pause on a known same-document navigation, or at the first observed change
   * for an intercepted link. Use intent to inspect the old page before interception.
   */
  readonly before?: (destination: string) => void
  /** The actual URL in a later browser task, including the original URL after cancellation. */
  readonly after: (url: string) => void
}

export interface PageNavigation {
  /** Observe URL changes until the enclosing scope closes. No initial notification. */
  readonly watch: (observer: Observer) => Effect.Effect<void, never, Scope.Scope>
  /** The current URL and subsequent distinct URLs, read afresh for each subscriber. */
  readonly urls: Stream.Stream<string>
}

function observe(active: () => boolean, observer: Observer) {
  const controller = new AbortController()
  const { signal } = controller
  const options = { capture: true, signal }
  let current = window.location.href
  let pending: Navigate | undefined
  let speculative: AbortSignal | undefined
  let changed = false
  let task: number | undefined

  const clearPending = () => {
    pending?.signal.removeEventListener("abort", schedule)
    pending = undefined
  }
  const observeUrl = () => {
    const url = window.location.href
    if (url === current) return
    current = url
    changed = true
    const marked = speculative && !speculative.aborted
    speculative = undefined
    if (pending) return clearPending()
    try {
      if (!marked) observer.intent?.(url)
      if (!signal.aborted && active()) observer.before?.(url)
    } catch (error) {
      // Polling can discover the change inside settle. The URL is already
      // recorded, so schedule only the resume and surface the callback defect.
      schedule()
      throw error
    }
  }
  const settle = () => {
    task = undefined
    if (signal.aborted || !active()) return
    observeUrl()
    if (pending) {
      if (!pending.defaultPrevented && !pending.signal.aborted) return
      clearPending()
    } else if (!changed) return
    changed = false
    if (!signal.aborted && active()) observer.after(current)
  }

  // A scheduler yield may still precede the History API updating location.
  const schedule = () => {
    if (task === undefined && !signal.aborted && active()) task = window.setTimeout(settle, 0)
  }
  const finish = (event: Event) => {
    if (signal.aborted || !active()) return
    schedule()
    observeUrl()
    // A successful redirect can commit the original URL. A state-only edit
    // also fires currententrychange but does not complete a pending move.
    if (pending && event.isTrusted && event.type !== "currententrychange") {
      clearPending()
      changed = true
    }
  }
  const navigate = (event: Navigate) => {
    if (!event.isTrusted || event.defaultPrevented || event.downloadRequest != null || !active())
      return
    const destination = event.destination.url
    if (destination === window.location.href) return
    schedule()
    // For a 204 or attachment Chromium emits no terminal event. Only pause
    // these requests if the page intercepts the link and actually changes URL.
    if (!event.destination.sameDocument) {
      speculative = event.signal
    } else {
      speculative = undefined
      clearPending()
      pending = event
      event.signal.addEventListener("abort", schedule, { once: true, signal })
    }
    observer.intent?.(destination)
    if (pending === event && !signal.aborted && active()) observer.before?.(destination)
  }

  const { navigation } = window as unknown as { readonly navigation?: Navigations }
  navigation?.addEventListener("navigate", navigate, options)
  navigation?.addEventListener("currententrychange", finish, options)
  navigation?.addEventListener("navigatesuccess", finish, options)
  navigation?.addEventListener("navigateerror", finish, options)
  window.addEventListener("popstate", schedule, options)
  window.addEventListener("hashchange", schedule, options)
  window.addEventListener(
    "pageshow",
    (event) => {
      if (event.persisted) finish(event)
    },
    options,
  )

  // Older browsers don't signal pushState or replaceState to isolated worlds.
  const poll = navigation
    ? undefined
    : window.setInterval(() => {
        if (window.location.href !== current) schedule()
      }, 1000)

  return () => {
    controller.abort()
    if (task !== undefined) window.clearTimeout(task)
    if (poll !== undefined) window.clearInterval(poll)
  }
}

export const navigation = Binding.handle<"content", PageNavigation>(() => ({
  id: "Navigation",
  hosts: ["content"],
  get: ({ content }) => {
    const active = content?.active ?? hasRuntime
    const watch = (observer: Observer) =>
      Effect.acquireRelease(
        Effect.sync(() => (active() ? observe(active, observer) : undefined)),
        (stop) => Effect.sync(() => stop?.()),
      ).pipe(Effect.asVoid)
    const urls = Stream.callback<string>((queue) =>
      Effect.gen(function* () {
        if (!active()) return Queue.endUnsafe(queue)
        const offer = (url: string) => Queue.offerUnsafe(queue, url)
        yield* watch({ after: offer })
        offer(window.location.href)
      }),
    ).pipe(Stream.changes)
    return { watch, urls }
  },
}))
