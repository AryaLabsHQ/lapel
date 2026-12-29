import { Effect, Scope } from "effect"
import type { Startup } from "../chrome/host.ts"
import { start } from "./startup.ts"

/** The page shares this world, so the entry touches no extension API and leaves no global behind. */
export function startMain(setup: Startup): void {
  const scope = Scope.makeUnsafe()
  const stop = start(setup, scope)
  if (scope.state._tag === "Closed") return
  const controller = new AbortController()
  Effect.runSync(
    Scope.addFinalizer(
      scope,
      Effect.sync(() => controller.abort()),
    ),
  )
  window.addEventListener(
    "pagehide",
    (event) => {
      if (event.isTrusted && !event.persisted) stop()
    },
    { capture: true, signal: controller.signal },
  )
}
