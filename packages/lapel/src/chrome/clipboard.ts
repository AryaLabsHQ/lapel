import { Effect, Schema } from "effect"
import * as Binding from "../binding.ts"

export class ClipboardError extends Schema.TaggedError<ClipboardError>()("ClipboardError", {
  reason: Schema.Literals(["InsecureContext", "Unfocused", "Unavailable", "WriteFailed"]),
}) {}

export const Clipboard = {
  write: Binding.define("Clipboard/write", {
    permissions: ["clipboardWrite"],
    hosts: ["content", "popup", "newtab"],
    run: (text: string) =>
      Effect.gen(function* () {
        if (!globalThis.isSecureContext)
          return yield* new ClipboardError({ reason: "InsecureContext" })
        if (!globalThis.document?.hasFocus())
          return yield* new ClipboardError({ reason: "Unfocused" })
        if (!globalThis.navigator?.clipboard?.writeText) {
          return yield* new ClipboardError({ reason: "Unavailable" })
        }
        yield* Effect.tryPromise({
          try: () => {
            globalThis.__LAPEL_TRACE__?.clipboardAttempt()
            return navigator.clipboard.writeText(text)
          },
          catch: () => new ClipboardError({ reason: "WriteFailed" }),
        })
      }),
  }),
}
