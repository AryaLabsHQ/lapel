import { Effect, type Scope } from "effect"
import { Rpc } from "effect/rpc"
import * as Action from "./action.ts"
import * as Binding from "./binding.ts"
import { connect } from "./browser/compute.ts"
import type { ActionDefect, TransportError } from "./browser/dispatch.ts"
import { supports } from "./capability.ts"
import { invoke, type Route, route } from "./chrome/channel.ts"
import { make, PlanError, Registry, type Resource, validId } from "./resource.ts"

type Invoke<P, S, E> = (payload: P) => Effect.Effect<S, E | TransportError | ActionDefect>

export type ComputeMethod<P, S, E> = Binding.MountHandle<"popup" | "newtab", Invoke<P, S, E>> &
  Pick<Action.Action<P, S, E>, "id" | "rpc">

type Methods<D> = {
  readonly [K in keyof D]: D[K] extends Action.Spec<infer P, infer S, infer E>
    ? ComputeMethod<P, S, E>
    : never
}
type Handlers<D> = {
  readonly [K in keyof D]: D[K] extends Action.Spec<infer P, infer S, infer E>
    ? (payload: P) => Effect.Effect<S, E>
    : never
}

export interface ComputeWorkerProps<D extends Action.Definitions> {
  readonly entry: string
  readonly actions: D
}

export type ComputeWorker<D extends Action.Definitions> = Resource<void> &
  Methods<D> & {
    /** Handlers receive only the payload. A worker has no document, storage or extension APIs. */
    implement(handlers: Handlers<D>): ComputeImplementation
  }

/** Planning checks the handlers without running one. */
export class ComputeImplementation {
  constructor(
    readonly owner: object,
    readonly routes: readonly Route[],
    readonly handlers: Readonly<Record<string, object>>,
    readonly issue?: string,
  ) {}
}

/** Run local computation off the page's thread, in a worker that starts with its first call. */
export function ComputeWorker<const D extends Action.Definitions>(
  id: string,
  { entry, actions }: ComputeWorkerProps<D>,
): ComputeWorker<D>
export function ComputeWorker(
  id: string,
  { entry, actions }: ComputeWorkerProps<Action.Definitions>,
) {
  const file = `compute/${id}.js`
  const names = Object.keys(actions ?? {})
  const worker = make(
    "Browser.ComputeWorker",
    id,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (!supports(graph.target, "computeWorker"))
        return yield* new PlanError({
          message: `Compute worker ${id} is not supported on ${graph.target.name}`,
          details: {
            code: "LAPEL_TARGET_UNSUPPORTED",
            target: graph.target.name,
            capability: "computeWorker",
            resource: id,
          },
        })
      if (!validId(id) || typeof entry !== "string" || !entry.trim() || !names.length)
        return yield* new PlanError({
          message: `Invalid compute worker ${id}. Expected a local entry and at least one action.`,
          details: { code: "LAPEL_COMPUTE_CONTRACT", resource: id },
        })
      graph.compute.set(id, { id, entry, file, declaration: worker })
    }),
  )
  // Every call from one page shares its worker, whichever command makes it.
  const connections = new WeakMap<Scope.Scope, ReturnType<typeof connect>>()
  function connection(scope: Scope.Scope | undefined) {
    if (!scope) throw new Error(`${id} needs the Scope of an extension page`)
    const existing = connections.get(scope)
    if (existing) return existing
    const created = connect(`/${file}`, id, scope)
    connections.set(scope, created)
    return created
  }

  function reference(name: string, spec: Action.Definitions[string] | undefined) {
    const action = `${id}/${name}`
    const schemas = spec?.[Action.definition]
    if (!validId(name) || name in worker || name === "implement" || !schemas || "from" in schemas)
      throw new Error(`Invalid compute action: ${action}`)
    const rpc = Rpc.make(action, schemas as Action.Schemas<unknown, unknown, unknown>)
    const owner = make("Browser.ComputeAction", action, worker)
    const handle = Binding.handle<"popup" | "newtab", Invoke<unknown, unknown, unknown>>(() => ({
      id: `Compute/${action}`,
      target: action,
      operation: "compute-rpc",
      hosts: ["popup", "newtab"],
      requires: "computeWorker",
      owner,
      get: ({ scope }) => {
        const send = connection(scope)
        return (payload) => invoke(rpc, payload, (input) => send(action, input))
      },
    }))
    return Object.assign(handle, { id: action, rpc, [Binding.mountable]: true as const })
  }
  const methods = Object.fromEntries(names.map((name) => [name, reference(name, actions[name])]))

  function implement(handlers: Readonly<Record<string, Invoke<unknown, unknown, unknown>>>) {
    const invalid = names.some(
      (name) => !Object.hasOwn(handlers, name) || typeof handlers[name] !== "function",
    )
    if (invalid || Object.keys(handlers).length !== names.length)
      return new ComputeImplementation(
        worker,
        [],
        {},
        `Expected exactly these handlers: ${names.join(", ")}`,
      )
    return new ComputeImplementation(
      worker,
      Object.entries(methods).flatMap(([name, { rpc }]) => {
        const run = handlers[name]
        return run ? [route(rpc, run)] : []
      }),
      Object.fromEntries(Object.entries(handlers).map(([name, run]) => [`${id}/${name}`, run])),
    )
  }
  return Object.assign(worker, methods, { implement })
}
