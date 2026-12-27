import { Effect, type Scope } from "effect"
import { isWorkerPermission, type WorkerPermission } from "../capability.ts"
import { make, PlanError, Registry, type Resource, validId } from "../resource.ts"
import { validHostPattern } from "./matches.ts"

/** Registration runs on the first turn. Fork ongoing work into the entry's Scope. */
export type Startup = Effect.Effect<void, never, Scope.Scope>

export class StartupImplementation {
  constructor(
    readonly owner: object,
    readonly setup: Startup,
  ) {}
}

export function withStartup<A>(resource: Resource<A>) {
  return Object.assign(resource, {
    implement: (setup: Startup) => new StartupImplementation(resource, setup),
  })
}

export interface WorkerProps {
  readonly entry: string
  readonly permissions?: Readonly<Partial<Record<WorkerPermission, string>>>
  readonly hosts?: Readonly<Record<string, string>>
}

function grants<K extends string>(
  values: Readonly<Record<string, string>> | undefined,
  valid: (name: unknown) => name is K,
  expected: string,
) {
  const entries: [K, string][] = []
  if (values === undefined) return entries
  if (
    !values ||
    typeof values !== "object" ||
    (Object.getPrototypeOf(values) !== Object.prototype && Object.getPrototypeOf(values) !== null)
  )
    return `Expected a map of ${expected} to reasons`
  for (const [key, reason] of Object.entries(values)) {
    if (!valid(key)) return `Invalid grant "${key}". Expected ${expected}`
    if (typeof reason !== "string" || !reason.trim()) return `Supply a nonempty reason for ${key}`
    entries.push([key, reason])
  }
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Register a single Chrome service worker alongside Lapel's command and menu listeners. */
export function Worker(id: string, props: WorkerProps) {
  const worker = make(
    "Chrome.Worker",
    id,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (graph.target.name !== "chrome") {
        return yield* new PlanError({
          message: `Chrome.Worker ${id} requires a Chrome target`,
          details: {
            code: "LAPEL_TARGET_UNSUPPORTED",
            resource: id,
            target: graph.target.name,
            capability: "Chrome.Worker",
          },
        })
      }
      const invalid = (field: string, message: string) =>
        new PlanError({
          message: `${id}: ${message}`,
          details: { code: "LAPEL_WORKER_CONTRACT", resource: id, field },
        })
      if (graph.worker)
        return yield* invalid("worker", "Only one worker may register background listeners")
      if (!validId(id) || typeof props.entry !== "string" || !props.entry.trim()) {
        return yield* invalid("entry", "Expected a worker id and a local entry")
      }
      const permissions = grants(
        props.permissions,
        isWorkerPermission,
        "supported Chrome worker permissions",
      )
      if (typeof permissions === "string") return yield* invalid("permissions", permissions)
      const hosts = grants(
        props.hosts,
        validHostPattern,
        "named HTTP(S) host patterns ending in /*",
      )
      if (typeof hosts === "string") return yield* invalid("hosts", hosts)
      for (const [permission, reason] of permissions) {
        const charges = graph.permissions.get(permission) ?? new Set<string>()
        charges.add(`${id}: ${reason}`)
        graph.permissions.set(permission, charges)
      }
      graph.worker = {
        id,
        entry: props.entry,
        declaration: worker,
        permissions: Object.fromEntries(permissions),
        hosts: Object.fromEntries(hosts),
      }
    }),
  )
  return withStartup(worker)
}
