import { Cause, type Context, Deferred, Effect, FiberSet, Layer, Scope } from "effect"
import { Rpc } from "effect/rpc"
import * as Action from "../action.ts"
import * as Binding from "../binding.ts"
import type { ActionDefect, TransportError } from "../browser/dispatch.ts"
import { type Resource, validId } from "../resource.ts"
import { invokeWorker, listenWorker, route, type Sender } from "./channel.ts"
import { type EventSource, isEventSource } from "./events.ts"
import {
  type EntryDefinition,
  type EntryPlan,
  HostImplementation,
  type Startup,
  StartupImplementation,
} from "./host.ts"

type Invoke<P, S, E> = (input: P) => Effect.Effect<S, E | ActionDefect | TransportError>
export type Method<P, S, E> = Binding.Handle<"popup" | "newtab" | "content", Invoke<P, S, E>> & {
  readonly id: string
  readonly rpc: Action.Action<P, S, E>["rpc"]
  readonly from: readonly Resource<unknown>[]
}

export const methods = Symbol("lapel/WorkerMethods")
type Methods<D> = {
  readonly [K in keyof D]: D[K] extends Action.Spec<infer P, infer S, infer E>
    ? Method<P, S, E>
    : never
}

type Empty = Record<never, never>
type Uses = Binding.Uses<"worker">
type API<U extends Uses> = Binding.Resolved<U, "worker">
type Handler<U extends Uses, P, S, E, R> = {
  readonly uses: U
  readonly authorize?: (sender: Sender, input: P) => boolean
  readonly run: (api: API<U>, input: P) => Effect.Effect<S, E, R>
}

// Discovery can identify a binding without starting the layer or calling the selector.
export const serviceActions = new WeakMap<
  object,
  { readonly service: Context.Key<unknown, unknown>; readonly select: object }
>()

/** Select an Effect operation from the worker layer after caller and payload checks. */
export function serviceAction<Id, Service, P, S, E, R>(
  service: Context.Service<Id, Service>,
  select: (service: Service) => (input: P) => Effect.Effect<S, E, R>,
  options?: { readonly authorize: (sender: Sender, input: NoInfer<P>) => boolean },
): Handler<Empty, P, S, E, Id | R> {
  const authorize = options?.authorize
  if (options !== undefined && typeof authorize !== "function")
    throw new Error("Worker.action options require an authorize function")
  const run = (_api: API<Empty>, input: P) => service.use((value) => select(value)(input))
  serviceActions.set(run, { service, select })
  return { uses: {}, run, ...(authorize && { authorize }) }
}

type Actions<D, U extends { [K in keyof D]: Uses }, R> = {
  readonly [K in keyof U]: K extends keyof D
    ? D[K] extends Action.Spec<infer P, infer S, infer E>
      ? Handler<U[K], P, S, E, R>
      : never
    : never
}

type Events<U extends Record<string, Uses>, A, R> = {
  readonly [K in keyof U]: {
    readonly uses: U[K]
    readonly source: EventSource<unknown>
    readonly run: (api: API<U[K]>, event: A[K & keyof A]) => Effect.Effect<void, never, R>
  }
} & {
  readonly [K in keyof A]: {
    readonly source: EventSource<A[K]>
    readonly uses: Uses
    readonly run: unknown
  }
}

type Operations<D, U extends { [K in keyof D]: Uses }, W extends Record<string, Uses>, A, R> = {
  readonly events?: Events<W, A, NoInfer<R>>
} & (keyof D extends never
  ? { readonly actions?: never }
  : { readonly actions: Actions<D, U, NoInfer<R>> })

interface Runtime<R> {
  readonly uses?: Uses
  readonly layer: Layer.Layer<R> | ((api: API<Uses>) => Layer.Layer<R>)
  readonly actions?: Readonly<Record<string, Handler<Uses, unknown, unknown, unknown, R>>>
  readonly events?: Events<Record<string, Uses>, Record<string, unknown>, R>
}

function reference<P, S, E>(
  owner: Resource<void>,
  id: string,
  schemas: Action.Schemas<P, S, E>,
): Method<P, S, E> {
  // Invalid caller lists fail closed at dispatch and receive a diagnostic during planning.
  const from = Object.freeze(Array.isArray(schemas.from) ? [...schemas.from] : [])
  const rpc = Rpc.make(id, schemas)
  const handle = Binding.handle<"popup" | "newtab" | "content", Invoke<P, S, E>>(() => ({
    id: `Worker/${id}`,
    target: id,
    operation: "worker-rpc",
    hosts: ["popup", "newtab", "content"],
    owner,
    callers: from,
    get: () => (payload) => invokeWorker(rpc, payload),
  }))
  return Object.assign(handle, { id, rpc, from })
}

function resolve(entry: EntryPlan, uses: Uses, sender?: Sender) {
  return Effect.provideService(Binding.resolve(uses, "worker"), Binding.Bindings, {
    mode: "live",
    host: "worker",
    allowed: new Set(entry.bindings),
    ...(sender && { sender }),
  })
}

function implementWorker<R>(
  owner: Resource<void>,
  table: Readonly<Record<string, Method<unknown, unknown, unknown>>>,
  options: Runtime<R>,
) {
  const definitions: EntryDefinition[] = []
  const invalid = (message: string) =>
    new HostImplementation(owner, [], () => Effect.die(new Error(message)), message)
  const names = Object.keys(table)
  if (Object.keys(options.actions ?? {}).length !== names.length)
    return invalid(`Expected exactly these worker actions: ${names.join(", ")}`)
  const { layer, uses, actions = {}, events = {} } = options
  if (uses && typeof layer !== "function") return invalid("Worker uses require a layer factory")
  if (layer !== Layer.empty) {
    if (typeof layer !== "function" && !Layer.isLayer(layer))
      return invalid("Expected a worker Layer")
    definitions.push({ id: `${owner.id}/start`, kind: "start", uses: uses ?? {} })
  }
  for (const [name, method] of Object.entries(table)) {
    const handler = actions[name]
    if (
      !Object.hasOwn(actions, name) ||
      !handler?.uses ||
      typeof handler.run !== "function" ||
      (handler.authorize !== undefined && typeof handler.authorize !== "function")
    )
      return invalid(`Invalid implementation of ${method.id}`)
    definitions.push({
      id: method.id,
      kind: "action",
      from: method.from,
      ...(handler.authorize && { authorize: handler.authorize }),
      uses: handler.uses,
      run: handler.run,
    })
  }
  for (const [name, handler] of Object.entries(events)) {
    const id = `${owner.id}/${name}`
    if (
      !validId(name) ||
      name === "start" ||
      Object.hasOwn(table, name) ||
      !handler?.uses ||
      typeof handler.run !== "function" ||
      !isEventSource(handler.source)
    )
      return invalid(`Invalid worker event: ${id}`)
    definitions.push({
      id,
      kind: "event",
      source: handler.source.name,
      permissions: handler.source.permissions,
      uses: handler.uses,
      run: handler.run,
    })
  }
  if (!definitions.length) return invalid("Expected worker actions, events or a layer")

  return new HostImplementation(owner, definitions, (entries) =>
    Effect.gen(function* () {
      const plan = new Map(entries.map((entry) => [entry.id, entry]))
      const planned = (name: string, kind: EntryPlan["kind"]) => {
        const id = `${owner.id}/${name}`
        const entry = plan.get(id)
        if (entry?.kind !== kind) throw new Error(`Unplanned worker ${kind}: ${id}`)
        return entry
      }
      // Register before acquisition. On shutdown, remove listeners and settle in-flight
      // handlers before releasing their services. Chrome may still discard a worker abruptly.
      const scope = yield* Effect.scope
      const lifetime = yield* Scope.fork(scope)
      const ready = yield* Deferred.make<Context.Context<R>>()
      const runEvent = yield* FiberSet.makeRuntime()
      if (names.length) {
        const routes = Object.entries(table).map(([name, method]) => {
          const entry = planned(name, "action")
          if (
            !entry.from?.length ||
            entry.from.length !== method.from.length ||
            method.from.some((caller) => !entry.from?.includes(caller.id))
          )
            throw new Error(`Unplanned worker callers: ${method.id}`)
          const handler = actions[name]
          if (!handler) throw new Error(`Missing worker action: ${method.id}`)
          return route(
            method.rpc,
            (input, sender) =>
              Effect.gen(function* () {
                const services = yield* Deferred.await(ready)
                const api = yield* resolve(entry, handler.uses, sender)
                return yield* Effect.provideContext(handler.run(api, input), services)
              }),
            handler.authorize,
            method.from,
          )
        })
        yield* listenWorker(routes)
      }
      for (const [name, handler] of Object.entries(events)) {
        const entry = planned(name, "event")
        if (entry.source !== handler.source.name)
          throw new Error(`Unplanned worker event source: ${entry.id}`)
        const api = yield* resolve(entry, handler.uses)
        yield* handler.source.listen((event) => {
          if (scope.state._tag === "Closed") return
          runEvent(
            Effect.gen(function* () {
              const services = yield* Deferred.await(ready)
              yield* Effect.provideContext(handler.run(api, event), services)
            }).pipe(
              Effect.tapCause((cause) =>
                scope.state._tag === "Closed" && Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.logError(`Worker event ${entry.id} failed`),
              ),
            ),
          )
        })
      }
      const services =
        typeof layer === "function"
          ? layer(yield* resolve(planned("start", "start"), uses ?? {}))
          : layer
      yield* Deferred.succeed(ready, yield* Layer.buildWithScope(services, lifetime))
    }),
  )
}

export function workerMethods<const D extends Action.Definitions>(
  owner: Resource<void>,
  declarations: D | undefined,
) {
  const specs: Action.Definitions = declarations ?? {}
  const table = Object.fromEntries(
    Object.entries(specs).map(([name, spec]) => {
      const id = `${owner.id}/${name}`
      if (
        !validId(name) ||
        name in owner ||
        name === "implement" ||
        name === "start" ||
        !spec ||
        typeof spec !== "object" ||
        !spec[Action.definition]
      )
        throw new Error(`Invalid worker action: ${id}`)
      return [name, reference(owner, id, spec[Action.definition])]
    }),
  )

  function implement(
    setup: keyof D extends never ? Startup : string extends keyof D ? Startup : never,
  ): StartupImplementation
  // Keep the no-layer case distinct. Defaulting R to never also pins it for
  // zero-argument handlers before TypeScript infers the layer factory output.
  function implement<
    const U extends { [K in keyof D]: Uses },
    const W extends Record<string, Uses> = Empty,
    const A extends Record<string, unknown> = Empty,
  >(
    options: Operations<D, U, W, A, never> & { readonly layer?: never; readonly uses?: never },
  ): HostImplementation
  function implement<
    R,
    const U extends { [K in keyof D]: Uses },
    const V extends Uses = Empty,
    const W extends Record<string, Uses> = Empty,
    const A extends Record<string, unknown> = Empty,
  >(
    options: Operations<D, U, W, A, R> &
      (
        | { readonly uses?: V; readonly layer: (api: API<V>) => Layer.Layer<R> }
        | { readonly uses?: never; readonly layer: Layer.Layer<R> }
      ),
  ): HostImplementation
  function implement<R>(options: Startup | Runtime<R> | Omit<Runtime<never>, "layer">) {
    if (Effect.isEffect(options)) {
      if (!Object.keys(table).length) return new StartupImplementation(owner, options)
      return implementWorker(owner, table, { layer: Layer.empty })
    }
    if (options && typeof options === "object" && "layer" in options)
      return implementWorker(owner, table, options)
    return implementWorker(owner, table, { ...options, layer: Layer.empty })
  }

  // Each handle above is constructed from the matching action's own schemas.
  const handles = table as Methods<D>
  return Object.assign(owner, handles, { [methods]: handles, implement })
}
