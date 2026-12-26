import { Context, Effect } from "effect"
import { Registry } from "./resource.ts"

interface Capability {
  readonly id: string
  readonly permissions: readonly chrome.runtime.ManifestPermission[]
}

type Access =
  | { readonly mode: "plan"; readonly record: (capability: Capability) => void }
  | { readonly mode: "live"; readonly allowed: ReadonlySet<string> }

/** Only setup has this service. Event handlers close over the resulting clients. */
export class Bindings extends Context.Service<Bindings, Access>()("lapel/Bindings") {}

export const define = <Args extends readonly unknown[], A, E>(
  id: string,
  spec: {
    readonly permissions?: readonly chrome.runtime.ManifestPermission[]
    readonly run: (...args: Args) => Effect.Effect<A, E>
  },
) =>
  Bindings.use((access) => {
    if (access.mode === "plan") {
      access.record({ id, permissions: spec.permissions ?? [] })
      return Effect.succeed(
        (..._args: Args): Effect.Effect<A, E> =>
          Effect.die(new Error(`Binding ${id} cannot be called while planning`)),
      )
    }
    if (!access.allowed.has(id)) {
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

export const discover = (id: string, setup: Effect.Effect<unknown, never, Bindings>) =>
  Effect.gen(function* () {
    const capabilities = new Map<string, Capability>()
    yield* setup.pipe(
      Effect.provideService(Bindings, {
        mode: "plan",
        record: (capability) => capabilities.set(capability.id, capability),
      }),
    )
    for (const capability of capabilities.values()) {
      yield* link(id, "use", capability.id, capability.permissions)
    }
    return [...capabilities.keys()].sort()
  })
