import { Cause, Context, Effect, Exit, Scope } from "effect"
import type { Startup } from "../chrome/entry.ts"
import { api } from "./platform.ts"

/** Worker listeners live until Chrome discards the service worker global. */
export function start(setup: Startup, scope = Scope.makeUnsafe()) {
  // Drain scheduler yields on this turn, as runSync does. Keep the fiber so
  // a genuinely suspended setup can be interrupted before it resumes late.
  const fiber = Effect.runFork(Scope.provide(setup, scope))
  fiber.currentDispatcher.flush()
  const result = fiber.pollUnsafe()
  if (!result) fiber.interruptUnsafe()
  const exit =
    result ??
    Exit.die(new Error("Setup must be synchronous. Use Effect.forkScoped for background work."))
  if (Exit.isFailure(exit)) {
    Effect.runFork(Scope.close(scope, exit))
    throw Cause.squash(exit.cause)
  }
  return () => {
    Effect.runFork(Scope.close(scope, Exit.void))
  }
}

export class ContentLifetime extends Context.Service<
  ContentLifetime,
  {
    readonly active: () => boolean
    readonly close: () => void
    /** What the script's activation passed to start. */
    readonly activation?: { readonly value: unknown }
  }
>()("lapel/ContentLifetime") {}

export function hasRuntime(): boolean {
  try {
    return Boolean(api().runtime.id)
  } catch {
    // Accessing an invalidated runtime can itself throw.
    return false
  }
}

export function startContent(setup: Startup): void {
  const scope = Scope.makeUnsafe()
  start(contentSetup(setup, scope), scope)
}

/** Test scripts follow the same page lifecycle as a compiled entry. */
export function contentSetup(
  setup: Effect.Effect<void, never, Scope.Scope | ContentLifetime>,
  scope: Scope.Closeable,
): Startup {
  const stop = () => {
    Effect.runFork(Scope.close(scope, Exit.void))
  }
  const active = () => {
    if (scope.state._tag === "Closed") return false
    if (hasRuntime()) return true
    stop()
    return false
  }
  // Chrome leaves the old isolated world alive on extension reload without
  // notifying it. A frozen document resumes its timers only on restoration.
  return Effect.gen(function* () {
    const page: Document & { readonly prerendering?: boolean } = globalThis.document
    const pending = page?.prerendering === true
    const initialize = Effect.provideService(setup, ContentLifetime, { active, close: stop })
    if (!pending) yield* initialize
    if (!active()) return
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    const timer = window.setInterval(active, 1000)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        controller.abort()
        window.clearInterval(timer)
      }),
    )
    window.addEventListener("pageshow", active, options)
    window.addEventListener(
      "pagehide",
      (event) => {
        if (event.isTrusted && !event.persisted) stop()
      },
      options,
    )
    if (pending) {
      // Chrome can inject before this page owns the tab. A synthetic event must
      // neither start the reader early nor consume its real activation listener.
      const activate = (event: Event) => {
        if (!event.isTrusted || page.prerendering !== false || !active()) return
        page.removeEventListener("prerenderingchange", activate, true)
        start(initialize, scope)
      }
      page.addEventListener("prerenderingchange", activate, options)
    }
  })
}
