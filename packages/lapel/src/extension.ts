import type { Effect } from "effect"
import type { PlanError, Registry } from "./resource.ts"

export interface Metadata {
  readonly name: string
  readonly version: string
  readonly description?: string
  readonly icons?: Readonly<Record<number, string>>
}

export interface Definition {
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
