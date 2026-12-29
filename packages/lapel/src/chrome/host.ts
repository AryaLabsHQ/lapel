import { Context, type Effect, type Scope } from "effect"
import type { Uses } from "../binding.ts"
import type { WorkerPermission } from "../capability.ts"
import type { Resource } from "../resource.ts"

/** Provided only when mounting a declared overlay in a document or test. */
export class ShadowRenderer extends Context.Service<
  ShadowRenderer,
  typeof import("./shadow-renderer.ts")
>()("lapel/ShadowRenderer") {}

/** What BrowserTest.overlay supplies in place of the browser. Production never provides it. */
export const OverlayFixtures = Context.Reference<
  | {
      readonly overrides: ReadonlyMap<object, unknown>
      /** Preparation failed, described as it is logged. */
      readonly failed: (description: string) => void
    }
  | undefined
>("lapel/OverlayFixtures", { defaultValue: () => undefined })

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
  readonly automatic?: true
  readonly subscription?: true
  readonly service?: true
}

/** How a command table's entry runs when it needs no input. */
export type PanelRole = "automatic" | "subscription" | "service"
export function panelRole(definition: Pick<EntryDefinition, PanelRole>): {
  readonly role?: PanelRole
} {
  if (definition.automatic) return { role: "automatic" }
  if (definition.subscription) return { role: "subscription" }
  return definition.service ? { role: "service" } : {}
}

export interface EntryPlan {
  readonly id: string
  readonly kind: EntryDefinition["kind"]
  readonly bindings: readonly string[]
  readonly from?: readonly string[]
  readonly source?: string
  readonly role?: PanelRole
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

/** An overlay's entry. Its component's types travel with it for BrowserTest.overlay. */
export class OverlayImplementation<
  Model = unknown,
  Message = unknown,
  Events = unknown,
  Props = unknown,
> extends HostImplementation {
  declare readonly types?: {
    readonly model: Model
    readonly message: Message
    readonly events: Events
    readonly props: Props
  }
}
