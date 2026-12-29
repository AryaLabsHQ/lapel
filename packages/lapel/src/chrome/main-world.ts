import { Effect } from "effect"
import type { ScriptRegistration } from "../registration.ts"
import type { Resource } from "../resource.ts"
import { type Startup, StartupImplementation } from "./host.ts"

export type MainWorld = Resource<ScriptRegistration> & {
  readonly matches: readonly string[]
  /**
   * Run beside the page's own code. The Effect receives no bindings, because
   * anything reachable here is also reachable by the page.
   */
  implement(setup: Startup): StartupImplementation
}

export function mainWorldMethods(
  host: Resource<ScriptRegistration> & { readonly matches: readonly string[] },
): MainWorld {
  return Object.assign(host, {
    implement(setup: Startup) {
      if (!Effect.isEffect(setup)) throw new Error(`${host.id} requires an Effect without bindings`)
      return new StartupImplementation(host, setup)
    },
  })
}
