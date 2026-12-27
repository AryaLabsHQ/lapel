import { Effect, Queue, type Scope, Stream } from "effect"
import * as Binding from "../binding.ts"
import { api } from "../browser/platform.ts"
import { hasRuntime } from "../browser/startup.ts"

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

interface Observer {
  /** Synchronous on navigate. Without the Navigation API this runs at first detection. */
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
  let pending: NavigateEvent | undefined
  let finished = false
  let task: number | undefined

  const settle = () => {
    task = undefined
    if (signal.aborted || !active()) return
    const url = window.location.href
    // A slow navigation may still be in flight. Only resume the old reader
    // once a cancellation, commit or back-forward cache restore is observable.
    if (url === current && !finished && !pending?.defaultPrevented && !pending?.signal.aborted)
      return
    const leaving = pending
    leaving?.signal.removeEventListener("abort", schedule)
    pending = undefined
    finished = false
    current = url
    if (!leaving) observer.before?.(url)
    if (!signal.aborted && active()) observer.after(url)
  }

  // A scheduler yield may still precede the History API updating location.
  const schedule = () => {
    if (task === undefined && !signal.aborted && active()) task = window.setTimeout(settle, 0)
  }
  const finish = (event: Event) => {
    if (pending && event.isTrusted) finished = true
    schedule()
  }
  const navigate = (event: NavigateEvent) => {
    if (!event.isTrusted || event.defaultPrevented || !active()) return
    const destination = event.destination.url
    if (destination === window.location.href) return
    pending?.signal.removeEventListener("abort", schedule)
    pending = event
    finished = false
    event.signal.addEventListener("abort", schedule, { once: true, signal })
    schedule()
    observer.before?.(destination)
  }

  const navigation = window.navigation
  navigation?.addEventListener("navigate", navigate, options)
  navigation?.addEventListener("currententrychange", finish, options)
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
