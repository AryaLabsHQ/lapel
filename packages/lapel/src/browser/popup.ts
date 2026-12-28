import { Cause, Effect } from "effect"
import { Bindings } from "../binding.ts"
import type { PopupSetup } from "../chrome/popup.ts"
import { api } from "./platform.ts"

export function installPopup(
  setup: PopupSetup,
  bindings: readonly string[],
  captureTab = bindings.some((id) => id.startsWith("Client/")),
): void {
  const root = document.getElementById("root")
  if (!root) throw new Error("Missing popup root")
  const run = Effect.gen(function* () {
    // Capture the opening tab once. Keep a failed lookup available to the client as a typed error.
    const tab = yield* Effect.cached(
      Effect.tryPromise(async () => {
        const [active] = await api().tabs.query({ active: true, currentWindow: true })
        return active?.id
      }),
    )
    if (captureTab) yield* Effect.ignore(tab)
    const mount = yield* Effect.provideService(setup, Bindings, {
      mode: "live",
      host: "popup",
      allowed: new Set(bindings),
      tab,
    })
    yield* mount(root)
    return yield* Effect.never
  })
  const fiber = Effect.runFork(
    (globalThis.__LAPEL_TRACE__?.popup(run) ?? run).pipe(
      Effect.scoped,
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.sync(() => {
              root.textContent = "Could not open this popup."
            }),
      ),
    ),
  )
  window.addEventListener("pagehide", () => fiber.interruptUnsafe(), { once: true })
}
