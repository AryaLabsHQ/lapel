import { Effect, type Scope } from "effect"
import { Rpc } from "effect/rpc"
import * as Action from "../action.ts"
import * as Binding from "../binding.ts"
import type { ActionDefect, TransportError } from "../browser/dispatch.ts"
import { ContentLifetime } from "../browser/startup.ts"
import type { ScriptRegistration } from "../registration.ts"
import { type Resource, validId } from "../resource.ts"
import { invokeScript, listenScript, route, type Target } from "./channel.ts"
import { HostImplementation, type Startup, StartupImplementation } from "./host.ts"
import { shadowMethods } from "./shadow.ts"

type Host = Resource<ScriptRegistration> & { readonly matches: readonly string[] }
type Uses = Binding.Uses<"content">
type Setup<U extends Uses, A> = {
  readonly uses: U
  readonly run: (api: Binding.Resolved<U, "content">) => Effect.Effect<A, never, Scope.Scope>
}

export type Automatic<Id extends string> = Host &
  ReturnType<typeof shadowMethods<Id>> & {
    implement(setup: Startup): StartupImplementation
    implement<const U extends Uses>(setup: Setup<U, void>): HostImplementation
  }

type Client<P, S, E> = {
  readonly at: (
    target: Target,
  ) => (payload: P) => Effect.Effect<S, E | TransportError | ActionDefect>
}

type Handlers<D> = {
  readonly [K in keyof D]: D[K] extends Action.Spec<infer P, infer S, infer E>
    ? (payload: P) => Effect.Effect<S, E>
    : never
}

export type WithActions<D> = Host & {
  readonly [K in keyof D]: D[K] extends Action.Spec<infer P, infer S, infer E>
    ? Binding.Handle<"worker", Client<P, S, E>> & Pick<Action.Action<P, S, E>, "id" | "rpc">
    : never
} & {
  /** Return null from run to close a disabled document without installing listeners. */
  implement<const U extends Uses>(setup: Setup<U, Handlers<D> | null>): HostImplementation
}

function reference(owner: Host, name: string, schemas: Action.Schemas<unknown, unknown, unknown>) {
  const id = `${owner.id}/${name}`
  const rpc = Rpc.make(id, schemas)
  const handle = Binding.handle<"worker", Client<unknown, unknown, unknown>>(() => ({
    id: `ScriptClient/${id}`,
    owner,
    operation: "script-rpc",
    hosts: ["worker"],
    target: id,
    get: () => ({
      at: (target) => (payload) => invokeScript(rpc, target, payload),
    }),
  }))
  return Object.assign(handle, { id, rpc })
}

type Handler = (payload: unknown) => Effect.Effect<unknown, unknown>
function hasHandlers(value: unknown, names: readonly string[]): value is Record<string, Handler> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === names.length &&
    names.every(
      (name) => Object.hasOwn(value, name) && typeof Reflect.get(value, name) === "function",
    )
  )
}

export function automaticMethods(
  resource: Resource<ScriptRegistration>,
  matches: readonly string[],
  actions?: Action.Definitions,
) {
  const host = Object.assign(resource, { matches })
  const names = Object.keys(actions ?? {})
  const methods = names.map((name) => {
    const spec = actions?.[name]
    if (
      !validId(name) ||
      name in host ||
      ["implement", "start", "commands"].includes(name) ||
      !spec ||
      typeof spec !== "object" ||
      !spec[Action.definition] ||
      "from" in spec[Action.definition]
    )
      throw new Error(`Invalid automatic action declaration: ${host.id}/${name}`)
    return [name, reference(host, name, spec[Action.definition])] as const
  })

  function implement({ uses, run }: Setup<Uses, unknown>) {
    const id = `${host.id}/start`
    const issue = !uses || typeof run !== "function" ? `Expected uses and run for ${id}` : undefined
    return new HostImplementation(
      host,
      [
        { id, kind: "start", uses, run },
        ...methods.map(([, method]) => ({ id: method.id, kind: "action" as const, uses: {}, run })),
      ],
      (entries) =>
        Effect.gen(function* () {
          const planned = new Map(entries.map((entry) => [entry.id, entry]))
          const start = planned.get(id)
          if (start?.kind !== "start")
            return yield* Effect.die(new Error(`Missing startup plan for ${id}`))
          for (const [, method] of methods) {
            if (planned.get(method.id)?.kind !== "action")
              return yield* Effect.die(new Error(`Unplanned automatic action: ${method.id}`))
          }
          const lifetime = yield* Effect.serviceOption(ContentLifetime)
          const api = yield* Effect.provideService(
            Binding.resolve(uses, "content"),
            Binding.Bindings,
            {
              mode: "live",
              host: "content",
              scriptId: host.id,
              allowed: new Set(start.bindings),
              ...(lifetime._tag === "Some" && { content: lifetime.value }),
            },
          )
          const handlers = yield* run(api)
          if (!methods.length) return
          if (handlers === null) {
            if (lifetime._tag === "Some") lifetime.value.close()
            return
          }
          if (!hasHandlers(handlers, names)) {
            return yield* Effect.die(
              new Error(`${id} must return exactly these handlers: ${names.join(", ")}`),
            )
          }
          // Setup is synchronous. Only expose handlers after their shared state is ready.
          const routes = methods.map(([name, { id, rpc }]) => {
            const handler = handlers[name]
            if (!handler) throw new Error(`Missing automatic action: ${id}`)
            return route(rpc, handler)
          })
          yield* listenScript(routes, matches)
        }),
      issue,
    )
  }

  if (actions) return Object.assign(host, Object.fromEntries(methods), { implement })
  const shadow = shadowMethods(host.id, host)
  return Object.assign(host, {
    commands: shadow.commands,
    implement(setup: Startup | Setup<Uses, void> | Parameters<typeof shadow.implement>[0]) {
      if (Effect.isEffect(setup)) return new StartupImplementation(host, setup)
      if ("component" in setup) return shadow.implement(setup)
      return implement(setup)
    },
  })
}
