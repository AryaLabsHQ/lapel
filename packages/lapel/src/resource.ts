import { Context, Data, Effect, Effectable } from "effect"
import type { Host } from "./binding.ts"
import type { Capability, Permission, WorkerPermission } from "./capability.ts"
import type { Edge, MenuPlan } from "./plan.ts"
import type {
  CommandRegistration,
  ComputeRegistration,
  NewTabRegistration,
  PopupRegistration,
  ScriptRegistration,
  WorkerRegistration,
} from "./registration.ts"
import { chromeTarget, type Target, type TargetName } from "./target.ts"

export class PlanError extends Data.TaggedError("PlanError")<{
  readonly message: string
  readonly cause?: unknown
  readonly details?: {
    readonly code: string
    readonly target?: TargetName
    readonly capability?: string
    readonly resource?: string
    readonly binding?: string
    readonly field?: string
    readonly source?: string
    readonly expected?: readonly string[]
    readonly actual?: string
    readonly related?: readonly string[]
  }
}> {}

export const validId = (id: string) => /^[A-Za-z][A-Za-z0-9_-]*$/.test(id)

interface Node {
  readonly owner: object
  readonly type: string
  readonly value: unknown
}

export interface Omission {
  readonly capability: Capability
  readonly resource?: string
  readonly field?: string
  readonly reason: string
}

interface StorageClaim {
  readonly area: "local" | "sync"
  readonly key: string
  /** A collection owns every key that starts with this one. */
  readonly prefix: boolean
  readonly owner: string
}

/** A script in the page's own world has no extension APIs, so it can never be a caller. */
export const isolated = (script: ScriptRegistration | undefined) =>
  script?.automatic && script.automatic.world !== "main" ? script : undefined

export const createRegistry = (namespace: string, target: Target = chromeTarget()) => ({
  target,
  namespace,
  omissions: [] as Omission[],
  nodes: new Map<string, Node>(),
  resolving: new Set<string>(),
  identities: new Map<string, object>(),
  worker: undefined as WorkerRegistration | undefined,
  /** Permissions declared on their own, by resource id. */
  grants: new Map<string, Readonly<Record<string, string>>>(),
  popups: new Map<string, PopupRegistration>(),
  newTab: undefined as NewTabRegistration | undefined,
  storage: [] as StorageClaim[],
  menus: new Map<string, MenuPlan>(),
  commands: new Map<string, CommandRegistration>(),
  scripts: new Map<string, ScriptRegistration>(),
  /** Loaded activation entries by script id. */
  activations: new Map<string, object>(),
  compute: new Map<string, ComputeRegistration>(),
  permissions: new Map<Permission | WorkerPermission, Set<string>>(),
  edges: new Map<string, Edge>(),
})

export class Registry extends Context.Service<Registry, ReturnType<typeof createRegistry>>()(
  "lapel/Registry",
) {}

export function omit(
  graph: Registry["Service"],
  capability: Capability,
  resource?: string,
  field?: string,
  host?: Host,
) {
  graph.omissions.push({
    capability,
    ...(resource && { resource }),
    ...(field && { field }),
    reason: `${graph.target.name} does not support ${capability}${host ? ` in ${host}` : ""}`,
  })
}

export type Declare<A> = Effect.Effect<A, PlanError, Registry>

export class Resource<A> extends Effectable.Class<A, PlanError, Registry> {
  constructor(
    readonly type: string,
    readonly id: string,
    private readonly initialize: Declare<A>,
  ) {
    super()
  }

  asEffect(): Declare<A> {
    return Registry.use((graph) =>
      Effect.gen({ self: this }, function* () {
        if (!this.id.split("/").every(validId)) {
          return yield* new PlanError({ message: `Invalid ${this.type} id "${this.id}"` })
        }
        const key = `${graph.namespace}/${this.id}`
        const existing = graph.nodes.get(key)
        if (existing) {
          if (existing.owner !== this) {
            return yield* new PlanError({
              message: `Duplicate resource ${key} (${existing.type} and ${this.type}). Reuse the declaration or change its id.`,
            })
          }
          // Only this particular Resource<A> can write its initialized value.
          return existing.value as A
        }
        if (graph.resolving.has(key)) {
          return yield* new PlanError({
            message: `Circular resource dependency: ${[...graph.resolving, key].join(" → ")}`,
          })
        }
        graph.resolving.add(key)
        const value = yield* this.initialize.pipe(
          Effect.ensuring(Effect.sync(() => graph.resolving.delete(key))),
        )
        graph.nodes.set(key, { owner: this, type: this.type, value })
        return value
      }),
    )
  }
}

export const make = <A>(type: string, id: string, initialize: Declare<A>) =>
  new Resource(type, id, initialize)
