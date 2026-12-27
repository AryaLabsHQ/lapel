import { Cause, Effect, Exit, Scope } from "effect"
import type { Startup } from "../chrome/entry.ts"
import { api } from "./platform.ts"

/** Worker listeners live until Chrome discards the service worker global. */
export function start(setup: Startup) {
  const scope = Scope.makeUnsafe()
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

export function startContent(setup: Startup): void {
  const close = start(setup)
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  const stop = () => {
    controller.abort()
    window.clearInterval(timer)
    close()
  }
  // Chrome leaves the old isolated world alive on extension reload without
  // notifying it. A frozen document resumes its timers only on restoration.
  const checkContext = () => {
    try {
      if (api().runtime.id) return
    } catch {
      // Accessing an invalidated runtime can itself throw.
    }
    stop()
  }
  const timer = window.setInterval(checkContext, 1000)
  window.addEventListener("pageshow", checkContext, options)
  window.addEventListener(
    "pagehide",
    (event) => {
      if (event.isTrusted && !event.persisted) stop()
    },
    options,
  )
}
