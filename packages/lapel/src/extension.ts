import type { Effect } from "effect"
import type { PlanError, Registry } from "./resource.ts"
import type { Target } from "./target.ts"

export { type Graph, planGraph as plan, type TargetGraph } from "./plan.ts"
export type { Target, TargetName } from "./target.ts"

export interface Metadata {
  readonly targets?: readonly Target[]
  readonly name: string
  readonly version: string
  readonly description?: string
  readonly icons?: Readonly<Record<number, string>>
  /** Published in the manifest. */
  readonly author?: { readonly email: string }
}

export interface Definition {
  readonly source?: string
  readonly id: string
  readonly metadata: Metadata
  readonly roots: Effect.Effect<unknown, PlanError, Registry>
}

/** Declare the extension's roots. Each build gets an independent registry. */
export const make = (id: string, metadata: Metadata, roots: Definition["roots"]): Definition => ({
  id,
  metadata,
  roots,
})

/** Resolve entries relative to the extension module, independently of the build's working directory. */
export const at = (definition: Definition, url: string): Definition => ({
  ...definition,
  source: url,
})
