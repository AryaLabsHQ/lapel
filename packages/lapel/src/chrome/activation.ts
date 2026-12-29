import type { Effect, Scope } from "effect"
import type { ContentContext } from "./navigation.ts"

export interface ActivationContext<A> extends ContentContext {
  /** Run the full script in this document. Only the first call counts. */
  readonly start: (value: A) => void
  /**
   * End the script in this document for good. This releases every listener, prevents a later `start`
   * and closes the full script if it is already running.
   */
  readonly close: () => void
}

type Run<A> = (context: ActivationContext<A>) => Effect.Effect<void, never, Scope.Scope>

/** The entry that runs first in an automatic script. This module must stay free of runtime imports. */
export class Activation<A = void> {
  constructor(readonly run: Run<A>) {}
}

/** Register listeners or inspect the page synchronously, then call `start` or `close` when you can decide. */
export function make<A = void>(run: Run<A>): Activation<A> {
  if (typeof run !== "function") throw new Error("Activation.make requires a function")
  return new Activation(run)
}
