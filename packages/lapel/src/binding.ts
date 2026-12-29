import { Context, Effect, type Scope } from "effect"
import { target as runtimeTarget } from "./browser/platform.ts"
import {
  isCapability,
  type Permission,
  permissionAccess,
  type Capability as Requirement,
  supports,
} from "./capability.ts"
import type { Sender } from "./chrome/channel.ts"
import type { Endpoint } from "./protocol.ts"
import { isolated, omit, PlanError, Registry, type Resource, validId } from "./resource.ts"
import type { TargetName } from "./target.ts"

export type Host = "content" | "popup" | "newtab" | "worker"

interface Constraints {
  readonly requires?: Requirement
  readonly localTo?: string
  readonly owner?: Resource<unknown>
  readonly hosts?: readonly Host[]
  readonly target?: string
  readonly callers?: readonly Resource<unknown>[]
  readonly operation?: "worker-rpc" | "script-rpc" | "compute-rpc"
  /** The activation whose value this binding reads. */
  readonly activation?: object
}

interface Capability extends Constraints {
  readonly id: string
  readonly permissions: readonly Permission[]
  readonly identity?: object
  readonly composite?: boolean
  readonly parent?: string
  readonly field?: string
}

type Access = {
  readonly host: Host
  readonly scriptId?: string
  readonly path?: readonly string[]
  readonly field?: string
} & (
  | {
      readonly mode: "plan"
      readonly target: TargetName
      readonly omit: (capability: Requirement, field?: string) => void
      readonly record: (capability: Capability) => void
    }
  | {
      readonly mode: "live"
      readonly target?: TargetName
      readonly allowed: ReadonlySet<string>
      readonly endpoints?: ReadonlyMap<string, Endpoint>
      readonly tab?: Effect.Effect<number | undefined, unknown>
      readonly sender?: Sender
      readonly content?: {
        readonly active: () => boolean
        readonly activation?: { readonly value: unknown }
      }
      /** An extension page's lifetime. */
      readonly scope?: Scope.Scope
      readonly overrides?: ReadonlyMap<object, unknown>
    }
)

/** Only setup has this service. Event handlers close over the resulting clients. */
export class Bindings extends Context.Service<Bindings, Access>()("lapel/Bindings") {}

const acquire = Symbol("lapel/handle")

/** An action has additional transport failures in the popup, but never in its own script. */
export interface Handle<H extends Host, A, Popup = A> {
  readonly _host?: (host: H) => void
  readonly [acquire]: (host: Host) => Effect.Effect<A | Popup, never, Bindings>
  readonly _types?: {
    readonly content: A
    readonly popup: Popup
    readonly newtab: A
    readonly worker: A
  }
}

/** Marks a binding a mounted element may hold. Other effects go through commands, where they can be verified. */
export const mountable: unique symbol = Symbol("lapel/mountable")
export type MountHandle<H extends Host, A = unknown> = Handle<H, A> & { readonly [mountable]: true }

export function isHandle(value: object): value is Handle<never, unknown> {
  return acquire in value
}

export function optional<H extends Host, A, P>(
  capability: Requirement,
  handle: Handle<H, A, P>,
): Handle<H, A | undefined, P | undefined> {
  return {
    [acquire]: (host) =>
      Bindings.use((access) => {
        if (!isCapability(capability))
          return invalid(
            `Unknown browser capability: ${capability}`,
            "LAPEL_UNKNOWN_CAPABILITY",
            capability,
            access,
          )
        if (supports({ name: access.target ?? runtimeTarget }, capability, host))
          return handle[acquire](host)
        if (access.mode === "plan") access.omit(capability, access.field)
        return Effect.succeed(undefined)
      }),
  }
}

export type Uses<H extends Host> = Readonly<Record<string, Handle<H, unknown>>>
export type Resolved<U extends Uses<never>, H extends Host> = {
  readonly [K in keyof U]: NonNullable<U[K]["_types"]>[H]
}

const invalid = (message: string, code: string, binding: string, access: Access) =>
  Effect.die(
    new PlanError({
      message,
      details: {
        code,
        binding,
        ...(access.field && { field: access.field }),
        ...(access.path && { related: access.path }),
      },
    }),
  )

function check(access: Access, capability: Capability) {
  const { id, hosts, localTo } = capability
  if (access.mode === "plan") {
    const parent = access.path?.at(-1)
    access.record({
      ...capability,
      ...(parent && { parent }),
      ...(access.field && { field: access.field }),
    })
    return
  }
  if (
    !access.allowed.has(id) ||
    (hosts && !hosts.includes(access.host)) ||
    (localTo && access.scriptId !== localTo)
  ) {
    throw new Error(`Unplanned binding: ${id}`)
  }
}

type Leaf<A> = Constraints & {
  readonly id: string
  readonly permissions?: readonly Permission[]
  readonly get: (access: Extract<Access, { mode: "live" }>) => A
}

/** Resolve the same identity for planning, production and test layers. */
export function handle<H extends Host, A, Popup = A>(
  leaf: (host: Host) => Leaf<A | Popup>,
): Handle<H, A, Popup> {
  const reference: Handle<H, A, Popup> = {
    [acquire]: (host) =>
      Bindings.use((access) =>
        Effect.sync(() => {
          const spec = leaf(host)
          check(access, { ...spec, permissions: spec.permissions ?? [], identity: reference })
          if (access.mode === "plan") return undefined as A | Popup
          if (!access.overrides) return spec.get(access)
          if (!access.overrides.has(reference)) throw new Error(`Missing test binding: ${spec.id}`)
          return access.overrides.get(reference) as A | Popup
        }),
      ),
  }
  return reference
}

export const define = <Args extends readonly unknown[], A, E, const H extends Host = Host>(
  id: string,
  spec: Constraints & {
    readonly hosts?: readonly H[]
    readonly permissions?: readonly Permission[]
    readonly run: (...args: Args) => Effect.Effect<A, E>
  },
) => {
  type Run = typeof spec.run
  const setup: Effect.Effect<Run, never, Bindings> = Bindings.use((access) => {
    check(access, { ...spec, id, permissions: spec.permissions ?? [], identity: setup })
    if (access.mode === "plan") {
      return Effect.succeed((..._args: Args): Effect.Effect<A, E> =>
        Effect.die(new Error(`Binding ${id} cannot be called while planning`)),
      )
    }
    if (access.overrides) {
      if (!access.overrides.has(setup)) return Effect.die(new Error(`Missing test binding: ${id}`))
      return Effect.succeed(access.overrides.get(setup) as Run)
    }
    if (globalThis.__LAPEL_TRACE__)
      return Effect.succeed(globalThis.__LAPEL_TRACE__.binding(id, spec.run))
    return Effect.succeed(spec.run)
  })
  const reference: Handle<H, Run> = { [acquire]: () => setup }
  return Object.assign(setup, reference)
}

export function resolve<const U extends Uses<NoInfer<H>>, H extends Host>(uses: U, host: H) {
  return resolveUses(uses, host)
}

/** Internal entry tables erase the per-handler host after the authoring API has checked it. */
export function resolveUses<const U extends Uses<never>, H extends Host>(uses: U, host: H) {
  return Effect.gen(function* () {
    const access = yield* Bindings
    if (access.host !== host)
      return yield* invalid(
        `Expected ${host} bindings in ${access.host}`,
        "LAPEL_BINDING_HOST",
        host,
        access,
      )
    const entries: [string, unknown][] = []
    for (const [key, binding] of Object.entries(uses)) {
      const field = access.field ? `${access.field}.uses.${key}` : `uses.${key}`
      const context = { ...access, field }
      if (!binding || typeof binding[acquire] !== "function") {
        return yield* invalid(`Invalid binding at ${field}`, "LAPEL_BINDING_IDENTITY", key, context)
      }
      const value = yield* Effect.provideService(binding[acquire](host), Bindings, context)
      entries.push([key, value])
    }
    return Object.fromEntries(entries) as Resolved<U, H>
  })
}

type Allowed<U> = { [H in Host]: U extends Uses<H> ? H : never }[Host]

export function compose<const H extends Host, const U extends Uses<H>, A>(
  id: string,
  hosts: readonly H[],
  uses: U,
  build: (resolved: Resolved<U, H>) => A,
): Handle<H, A> {
  return composite(id, hosts, uses, build)
}

function composite<H extends Host, U extends Uses<never>, A>(
  id: string,
  hosts: readonly Host[],
  uses: U,
  build: (resolved: Resolved<U, H>) => A,
): Handle<H, A> {
  const reference: Handle<H, A> = {
    [acquire]: (host) =>
      Bindings.use((access) =>
        Effect.gen(function* () {
          if (!id.split("/").every(validId)) {
            return yield* invalid(`Invalid binding id: ${id}`, "LAPEL_BINDING_IDENTITY", id, access)
          }
          const path = access.path ?? []
          if (path.includes(id)) {
            return yield* invalid(
              `Circular binding dependency: ${[...path, id].join(" → ")}`,
              "LAPEL_BINDING_CYCLE",
              id,
              access,
            )
          }
          check(access, { id, hosts, identity: reference, composite: true, permissions: [] })
          const resolved = yield* Effect.provideService(resolveUses(uses, host as H), Bindings, {
            ...access,
            path: [...path, id],
          })
          return access.mode === "plan" ? (undefined as A) : build(resolved)
        }),
      ),
  }
  return reference
}

export function make<const U extends Uses<never>, Args extends readonly unknown[], A, E>(
  id: string,
  spec: {
    readonly uses: U
    readonly run: (resolved: Resolved<U, Allowed<U>>, ...args: Args) => Effect.Effect<A, E>
  },
): Handle<Allowed<U>, (...args: Args) => Effect.Effect<A, E>> {
  // A composite is available exactly where all its dependencies resolve.
  const name = `Binding/${id}`
  return composite(name, ["popup", "newtab", "content", "worker"], spec.uses, (resolved) => {
    const run = (...args: Args) => spec.run(resolved, ...args)
    return globalThis.__LAPEL_TRACE__?.binding(name, run) ?? run
  })
}

/** Keep the reason even when another route already requested the permission. */
export const link = (
  from: string,
  operation: string,
  to: string,
  permissions: readonly Permission[] = [],
  context: { readonly host?: Host; readonly field?: string } = {},
) =>
  Registry.use((graph) =>
    Effect.gen(function* () {
      const host = context.host ?? "worker"
      const charged: Permission[] = []
      let requiresUserGesture = false
      for (const permission of permissions) {
        const access = permissionAccess(graph.target, permission, host)
        if (!access)
          return yield* new PlanError({
            message: `${from} cannot request ${permission} in ${host} on ${graph.target.name}`,
            details: {
              code: "LAPEL_TARGET_UNSUPPORTED",
              target: graph.target.name,
              capability: permission,
              resource: from,
              binding: to,
              ...(context.field && { field: context.field }),
            },
          })
        if (access === "userGesture") requiresUserGesture = true
        else charged.push(permission)
      }
      const edge = {
        from,
        operation,
        to,
        ...context,
        ...(requiresUserGesture && { requiresUserGesture: true as const }),
      }
      graph.edges.set(JSON.stringify(edge), edge)
      for (const name of charged) {
        const reasons = graph.permissions.get(name) ?? new Set<string>()
        reasons.add(`${from} → ${operation} → ${to}`)
        graph.permissions.set(name, reasons)
      }
    }),
  )

export const discover = (id: string, host: Host, setup: Effect.Effect<unknown, never, Bindings>) =>
  Effect.gen(function* () {
    const graph = yield* Registry
    const capabilities: Capability[] = []
    const scriptId = host === "content" ? id.split("/")[0] : undefined
    yield* setup.pipe(
      Effect.provideService(Bindings, {
        mode: "plan",
        host,
        target: graph.target.name,
        omit: (capability, field) =>
          omit(graph, capability, id, field, supports(graph.target, capability) ? host : undefined),
        ...(scriptId && { scriptId }),
        field: id.split("/").at(-1) ?? id,
        record: (capability) => capabilities.push(capability),
      }),
    )
    for (const capability of capabilities) {
      const { hosts, localTo, identity, composite, owner, parent, target, field } = capability
      const details = {
        resource: id,
        binding: capability.id,
        ...(field && { field }),
      }
      if ((hosts && !hosts.includes(host)) || (localTo && localTo !== scriptId)) {
        const reason = localTo
          ? `cannot call ${capability.id} across scripts`
          : `cannot use ${capability.id} in ${host}`
        return yield* new PlanError({
          message: `${id} ${reason} at ${field}`,
          details: {
            ...details,
            code: "LAPEL_BINDING_HOST",
            expected: localTo ? [localTo] : (hosts ?? []),
            actual: localTo ? (scriptId ?? host) : host,
          },
        })
      }
      if (capability.requires && !supports(graph.target, capability.requires, host)) {
        const advice =
          capability.requires === "openShortcuts" && graph.target.name === "safari"
            ? ". Use Browser.whenSupported(Browser.Capability.openShortcuts, Browser.openShortcuts) and show instructions for Safari Settings when unavailable."
            : ""
        return yield* new PlanError({
          message: `${id} requires ${capability.requires} on ${graph.target.name} at ${field}${advice}`,
          details: {
            ...details,
            code: "LAPEL_TARGET_UNSUPPORTED",
            target: graph.target.name,
            capability: capability.requires,
          },
        })
      }
      if (capability.operation === "worker-rpc") {
        const caller = id.split("/")[0] ?? id
        const script = graph.scripts.get(caller)
        const registration =
          host === "popup"
            ? graph.popups.get(caller)
            : host === "newtab"
              ? graph.newTab
              : isolated(script)
        if (
          !registration ||
          !capability.callers?.some((resource) => resource === registration.declaration)
        )
          return yield* new PlanError({
            message: `${caller} cannot call ${target} at ${field ?? id}`,
            details: {
              ...details,
              code: "LAPEL_ACTION_CALLER",
              binding: target ?? capability.id,
              expected: capability.callers?.map((resource) => resource.id) ?? [],
              actual: caller,
            },
          })
      }
      if (capability.activation && scriptId) {
        const planned = graph.activations.get(scriptId)
        // A fixture plans the script without loading the activation it declares.
        const declared = planned === undefined && graph.scripts.get(scriptId)?.activation
        if (!declared && planned !== capability.activation)
          return yield* new PlanError({
            message: `${id} reads an activation that ${scriptId} does not declare at ${field}`,
            details: { ...details, code: "LAPEL_ACTIVATION" },
          })
      }
      if (owner) yield* owner
      if (target && localTo) {
        const locals = graph.scripts.get(localTo)?.locals
        const children = locals?.get(id) ?? new Set<string>()
        children.add(target)
        locals?.set(id, children)
      }
      if (identity && composite) {
        const existing = graph.identities.get(capability.id)
        if (existing && existing !== identity)
          return yield* new PlanError({
            message: `Duplicate binding ${capability.id} at ${field}`,
            details: { ...details, code: "LAPEL_BINDING_IDENTITY" },
          })
        graph.identities.set(capability.id, identity)
      }
      yield* link(
        parent ?? id,
        capability.operation ?? (target ? (host === "popup" ? "document-rpc" : "local") : "use"),
        target ?? capability.id,
        capability.permissions,
        { host, ...(field && { field }) },
      )
    }
    return [...new Set(capabilities.map((capability) => capability.id))].sort()
  })
