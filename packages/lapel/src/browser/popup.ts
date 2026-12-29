import { Cause, Effect } from "effect"
import { Bindings } from "../binding.ts"
import type { PopupSetup } from "../chrome/popup.ts"
import { api } from "./platform.ts"
import { startup } from "./prepare.ts"

export const openFailure = (host: "popup" | "newtab") =>
  `Could not open this ${host === "newtab" ? "page" : "popup"}.`

export function installPopup(
  setup: PopupSetup,
  bindings: readonly string[],
  captureTab = bindings.some((id) => id.startsWith("Client/")),
  host: "popup" | "newtab" = "popup",
): void {
  const root = document.getElementById("root")
  if (!root) throw new Error(`Missing ${host} root`)
  const early = startup()
  early?.loaded()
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
      host,
      allowed: new Set(bindings),
      tab,
      scope: yield* Effect.scope,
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
              root.textContent = openFailure(host)
            }),
      ),
      Effect.ensuring(Effect.sync(() => early?.release())),
    ),
  )
  window.addEventListener("pagehide", (event) => {
    // A new tab can return from the back-forward cache with its state intact.
    if (host === "popup" || !event.persisted) fiber.interruptUnsafe()
  })
}
