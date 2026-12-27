import { Context, type Effect, type Scope } from "effect"
import type { Uses } from "../binding.ts"
import type { WorkerPermission } from "../capability.ts"
import type { Resource } from "../resource.ts"

/** Provided only when mounting a declared overlay in a document or test. */
export class ShadowRenderer extends Context.Service<
  ShadowRenderer,
  typeof import("./shadow-renderer.ts")
>()("lapel/ShadowRenderer") {}

/** Registration runs on the first turn. Fork ongoing work into the entry's Scope. */
export type Startup = Effect.Effect<void, never, Scope.Scope>

export class StartupImplementation {
  constructor(
    readonly owner: object,
    readonly setup: Startup,
  ) {}
}

/** Planning examines these values without evaluating the worker layer or any listener. */
export interface EntryDefinition {
  readonly id: string
  readonly kind: "action" | "event" | "command" | "start"
  readonly uses: Uses<never>
  readonly from?: readonly Resource<unknown>[]
  readonly permissions?: readonly WorkerPermission[]
  readonly source?: string
  readonly run?: object
  readonly authorize?: object
}

export interface EntryPlan {
  readonly id: string
  readonly kind: EntryDefinition["kind"]
  readonly bindings: readonly string[]
  readonly from?: readonly string[]
  readonly source?: string
}

export class HostImplementation {
  constructor(
    readonly owner: object,
    readonly definitions: readonly EntryDefinition[],
    readonly setup: (entries: readonly EntryPlan[]) => Startup,
    readonly issue?: string,
    readonly shadow?: boolean,
  ) {}
}
