import { Effect } from "effect"
import { isWorkerPermission, type WorkerPermission } from "../capability.ts"
import { make, PlanError, Registry, type Resource, validId } from "../resource.ts"
import { grants } from "./entry.ts"

export interface PermissionsProps {
  /** Each permission with the reason the extension keeps it. */
  readonly permissions: Readonly<Partial<Record<WorkerPermission, string>>>
}

/** Keep Chrome permissions that no binding charges, without declaring a worker. */
export function Permissions<const Id extends string>(
  id: Id,
  props: PermissionsProps,
): Resource<void> {
  return make(
    "Chrome.Permissions",
    id,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (graph.target.name !== "chrome")
        return yield* new PlanError({
          message: `Chrome.Permissions ${id} requires a Chrome target`,
          details: {
            code: "LAPEL_TARGET_UNSUPPORTED",
            resource: id,
            target: graph.target.name,
            capability: "Chrome.Permissions",
          },
        })
      const invalid = (message: string) =>
        new PlanError({
          message: `${id}: ${message}`,
          details: { code: "LAPEL_PERMISSIONS_CONTRACT", resource: id, field: "permissions" },
        })
      const declared = grants(
        props.permissions,
        isWorkerPermission,
        "supported Chrome worker permissions",
      )
      if (typeof declared === "string") return yield* invalid(declared)
      if (!validId(id) || !declared.length)
        return yield* invalid("Expected an id and at least one permission with a reason")
      for (const [permission, reason] of declared) {
        const charges = graph.permissions.get(permission) ?? new Set<string>()
        charges.add(`${id}: ${reason}`)
        graph.permissions.set(permission, charges)
      }
      graph.grants.set(id, Object.fromEntries(declared))
    }),
  )
}
