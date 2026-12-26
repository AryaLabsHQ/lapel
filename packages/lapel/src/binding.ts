import { Context, Effect } from "effect"
import type { Endpoint } from "./protocol.ts"
import { PlanError, Registry, type Resource } from "./resource.ts"

type Host = "content" | "popup"

interface Constraints {
  readonly localTo?: string
  readonly owner?: Resource<unknown>
  readonly hosts?: readonly Host[]
}

interface Capability extends Constraints {
  readonly id: string
  readonly permissions: readonly chrome.runtime.ManifestPermission[]
}

type Access =
  | { readonly mode: "plan"; readonly record: (capability: Capability) => void }
  | {
      readonly mode: "live"
      readonly host: Host
      readonly allowed: ReadonlySet<string>
      readonly endpoints?: ReadonlyMap<string, Endpoint>
      readonly tab?: Effect.Effect<number | undefined, unknown>
    }

/** Only setup has this service. Event handlers close over the resulting clients. */
export class Bindings extends Context.Service<Bindings, Access>()("lapel/Bindings") {}

export const define = <Args extends readonly unknown[], A, E>(
  id: string,
  spec: Constraints & {
    readonly permissions?: readonly chrome.runtime.ManifestPermission[]
    readonly run: (...args: Args) => Effect.Effect<A, E>
  },
) =>
  Bindings.use((access) => {
    if (access.mode === "plan") {
      access.record({ ...spec, id, permissions: spec.permissions ?? [] })
      return Effect.succeed(
        (..._args: Args): Effect.Effect<A, E> =>
          Effect.die(new Error(`Binding ${id} cannot be called while planning`)),
      )
    }
    if (!access.allowed.has(id) || (spec.hosts && !spec.hosts.includes(access.host))) {
      return Effect.die(new Error(`Unplanned binding: ${id}`))
    }
    return Effect.succeed(spec.run)
  })

/** Keep the reason even when another route already requested the permission. */
export const link = (
  from: string,
  operation: string,
  to: string,
  permissions: readonly chrome.runtime.ManifestPermission[] = [],
) =>
  Registry.use((graph) =>
    Effect.sync(() => {
      const edge = { from, operation, to }
      graph.edges.set(JSON.stringify(edge), edge)
      for (const name of permissions) {
        const reasons = graph.permissions.get(name) ?? new Set<string>()
        reasons.add(`${from} → ${operation} → ${to}`)
        graph.permissions.set(name, reasons)
      }
    }),
  )

export const discover = (id: string, host: Host, setup: Effect.Effect<unknown, never, Bindings>) =>
  Effect.gen(function* () {
    const capabilities: Capability[] = []
    yield* setup.pipe(
      Effect.provideService(Bindings, {
        mode: "plan",
        record: (capability) => capabilities.push(capability),
      }),
    )
    for (const capability of capabilities) {
      if (capability.hosts && !capability.hosts.includes(host)) {
        return yield* new PlanError({ message: `${id} cannot use ${capability.id} in ${host}` })
      }
      if (capability.localTo && !id.startsWith(`${capability.localTo}/`)) {
        return yield* new PlanError({
          message: `${id} cannot call ${capability.id} across scripts`,
        })
      }
      if (capability.owner) yield* capability.owner
      yield* link(id, "use", capability.id, capability.permissions)
    }
    return [...new Set(capabilities.map((capability) => capability.id))].sort()
  })
