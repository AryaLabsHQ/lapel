import { Effect } from "effect"
import { Probe } from "./resources.ts"

declare global {
  interface Window {
    probe?: { readonly privileged: boolean; readonly globals: readonly string[] }
  }
}

export default Probe.implement(
  Effect.gen(function* () {
    const extension: unknown = Reflect.get(globalThis, "chrome")
    const privileged =
      typeof extension === "object" &&
      extension !== null &&
      ["storage", "tabs", "scripting"].some((name) => name in extension)
    window.probe = {
      privileged,
      globals: Object.getOwnPropertySymbols(globalThis)
        .map(String)
        .filter((name) => name.includes("lapel")),
    }
    yield* Effect.addFinalizer(() => Effect.sync(() => delete window.probe))
  }),
)
