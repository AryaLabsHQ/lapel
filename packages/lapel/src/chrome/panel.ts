import { Cause, Context, Duration, Effect, Layer, type Schema, Stream } from "effect"
import { Command, Component, Subscription, type View } from "effect/ui"
import type { BrowserHost, Html } from "effect/ui/html"
import * as Binding from "../binding.ts"
import { make, PlanError, Registry, validId } from "../resource.ts"
import {
  command,
  type MutationTarget,
  mutation,
  type PanelQuery,
  queries,
  querySetup,
} from "./panel-state.ts"
import type { Mount, PopupSetup } from "./popup.ts"
import type { Preparable } from "./preparation.ts"

type Empty = Record<never, never>
type AsArgs<A> = unknown extends A ? Empty : A extends Command.ArgsInput ? A : never
type Host = "popup" | "newtab" | "content"

type CommandSpec<
  H extends Host,
  U extends Binding.Uses<H>,
  A extends Command.ArgsInput,
  Message,
> = {
  readonly uses: U
  readonly args?: A
  readonly mode?: Command.Mode
  /** The page runs this by itself, without input. Verification then expects a result before any input. */
  readonly automatic?: boolean
  readonly invalidates?: readonly MutationTarget[]
  readonly afterRefetch?: Duration.Input
  readonly run: (
    api: Binding.Resolved<U, H>,
    args: Command.ArgsOf<A>,
  ) => Effect.Effect<Message, never, Command.FrameworkService>
}

type SubscriptionSpec<H extends Host, U extends Binding.Uses<H>, Message> = {
  readonly uses: U
  readonly stream: (api: Binding.Resolved<U, H>) => Stream.Stream<Message>
}

type MountServices<H extends Host> = Readonly<Record<string, Binding.MountHandle<H>>>

// Effect UI tracks each service as a distinct requirement of the component.
declare const identity: unique symbol
type Service<Key extends string> = { readonly [identity]: Key }

interface Definition<H extends Host> {
  readonly id: string
  readonly uses: Binding.Uses<H>
  readonly run?: object
  readonly query?: object
  readonly automatic?: true
  readonly subscription?: true
  readonly service?: true
  readonly invalidates?: readonly string[]
}

interface Wiring<R, H extends Host> {
  readonly owner: object
  readonly layer: Layer.Layer<R, never, Binding.Bindings>
  readonly definitions: readonly Definition<H>[]
}

const wiring = Symbol("lapel/PanelCommands")
export const CommandGrants = Context.Reference<
  ReadonlyMap<string, ReadonlySet<string>> | undefined
>("lapel/CommandGrants", {
  defaultValue: () => undefined,
})
interface Commands<Id extends string, M extends Schema.Top, R, H extends Host> {
  readonly [wiring]: Wiring<R, H> & { readonly id: Id; readonly message: M }
}

export function commandTable<Id extends string, M extends Schema.Top, R, H extends Host>(
  id: Id,
  owner: object,
  commands: Commands<Id, M, R, H>,
) {
  const setup = commands?.[wiring]
  if (setup?.owner !== owner) throw new Error(`${id} requires its own command table`)
  return setup
}

export function componentTable<Id extends string, M extends Schema.Top, R, H extends Host>(
  id: Id,
  owner: object,
  commands: Commands<Id, M, R, H>,
  component: { readonly message: unknown },
) {
  const setup = commandTable(id, owner, commands)
  if (!Component.isComponent(component) || !Object.is(component.message, setup.message))
    throw new Error(
      `${id} requires its own command table and a component with the same message schema`,
    )
  return setup
}

/** @internal Access the planned command table without instantiating its layer. */
export function panelDefinition(commands: object, id: string) {
  if (!(wiring in commands)) return
  const setup = commands[wiring] as Wiring<unknown, Host>
  return setup.definitions.find((definition) => definition.id === id)
}

type Services<
  H extends Host,
  Id extends string,
  M extends Schema.Top,
  K extends string,
  A extends Record<string, unknown>,
  Q,
  S extends string = never,
  B extends MountServices<H> = Empty,
> = Commands<Id, M, Service<`${Id}/${K | S | (keyof B & string)}`> | Q, H> & {
  readonly [Name in K]: Command.Service<
    Service<`${Id}/${Name}`>,
    `${Id}/${Name}`,
    Command.ArgsOf<AsArgs<A[Name]>>,
    M,
    false
  >
} & {
  readonly [Name in S]: Subscription.Subscription<M["Type"], Service<`${Id}/${Name}`>>
} & {
  readonly [Name in keyof B & string]: Context.Service<
    Service<`${Id}/${Name}`>,
    Binding.Resolved<B, H>[Name]
  >
}

export class PanelImplementation<C, R, H extends Host = "popup"> implements Wiring<R, H> {
  constructor(
    readonly owner: object,
    readonly component: C,
    readonly commands: object,
    readonly definitions: readonly Definition<H>[],
    readonly layer: Layer.Layer<R, never, Binding.Bindings>,
    readonly prepare: readonly Preparable<H>[] = [],
  ) {}
}

/** An Effect-owned DOM mount. Planning checks its identity without touching the document. */
export class MountImplementation {
  readonly setup: PopupSetup
  constructor(
    readonly owner: object,
    mount: Mount,
  ) {
    if (typeof mount !== "function") throw new Error("Expected an Effect mount function")
    this.setup = Effect.succeed(mount)
  }
}

export interface PanelInput<
  Id extends string,
  H extends Host,
  M extends Schema.Top,
  R,
  Name extends string,
  Model,
  Events,
  V extends View.Elements,
  L,
  P = Empty,
> {
  readonly commands: Commands<Id, M, R, H>
  readonly component: Component.Members<
    Name,
    P,
    Model,
    NoInfer<M["Type"]>,
    Events,
    NoInfer<R> | Html.Host,
    V,
    L
  > &
    BrowserHost.HtmlRoot<V>
}

export function panelMethods<const Id extends string, H extends Host>(
  id: Id,
  owner: object,
  host: H,
) {
  type Uses = Binding.Uses<H>
  /** A panel without commands needs no defect message. */
  function commands<M extends Schema.Top>(
    message: M,
    table?: Readonly<Record<string, never>>,
  ): Services<H, Id, M, never, Empty, never>
  function commands<
    M extends Schema.Top,
    const U extends Record<string, Uses> = Empty,
    const A extends Record<string, unknown> = Empty,
    const Q extends readonly (H extends "content" ? never : PanelQuery<Id>)[] = readonly [],
    const S extends Record<string, Uses> = Empty,
    const B extends MountServices<H> = Empty,
  >(
    message: M,
    // Infer uses and args separately so each handler sees its own decoded inputs.
    table: {
      readonly [K in keyof U]: CommandSpec<H, U[K], AsArgs<A[K & string]>, NoInfer<M["Type"]>>
    } & {
      readonly [K in keyof A]: { readonly uses: Uses; readonly args?: A[K]; readonly run: unknown }
    },
    options: {
      readonly onDefect: (name: (keyof U | keyof S) & string) => NoInfer<M["Type"]>
      readonly queries?: Q
      /** Bound streams the component can list in its subscriptions. */
      readonly subscriptions?: {
        readonly [K in keyof S]: SubscriptionSpec<H, S[K], NoInfer<M["Type"]>>
      }
      /** Bindings a mount can yield from the table, such as a document's editor. */
      readonly services?: B
    },
  ): Services<H, Id, M, keyof U & string, A, Q[number]["Identifier"], keyof S & string, B>
  function commands<
    M extends Schema.Top,
    const U extends Record<string, Uses>,
    const A extends Record<string, unknown>,
    const Q extends readonly PanelQuery<Id>[],
    const S extends Record<string, Uses>,
    const B extends MountServices<H>,
  >(
    message: M,
    table: {
      readonly [K in keyof U]: CommandSpec<H, U[K], AsArgs<A[K & string]>, M["Type"]>
    } = {} as never,
    options: {
      readonly onDefect?: (name: (keyof U | keyof S) & string) => M["Type"]
      readonly queries?: Q
      readonly subscriptions?: { readonly [K in keyof S]: SubscriptionSpec<H, S[K], M["Type"]> }
      readonly services?: B
    } = {},
  ) {
    type Name = (keyof U | keyof S) & string
    const streams = options.subscriptions ?? ({} as NonNullable<typeof options.subscriptions>)
    const onDefect =
      options.onDefect ??
      ((name: Name): M["Type"] => {
        throw new Error(`Unhandled defect in ${id}/${name}`)
      })
    if (
      typeof options.onDefect !== "function" &&
      Object.keys(table).length + Object.keys(streams).length + (options.queries?.length ?? 0)
    )
      throw new Error(`${id} needs an onDefect message handler`)
    // Narrow each service to its own planned bindings before resolving them.
    const granted = <const B extends Uses>(key: string, uses: B) =>
      CommandGrants.use((grants) =>
        Binding.resolve(uses, host).pipe(
          Effect.updateService(Binding.Bindings, (access) =>
            grants && access.mode === "live"
              ? { ...access, allowed: grants.get(key) ?? new Set<string>() }
              : access,
          ),
        ),
      )
    const definitions: Definition<H>[] = []
    const layers: Layer.Layer<Service<`${Id}/${Name}`>, never, Binding.Bindings>[] = []
    const queryLayers: Layer.Layer<never, never, Binding.Bindings>[] = []
    for (const query of options.queries ?? []) {
      const setup = query?.[querySetup]
      if (host === "content" || setup?.owner !== owner)
        throw new Error(`${id} requires its own queries`)
      if (
        Object.hasOwn(table, setup.id.slice(id.length + 1)) ||
        definitions.some((item) => item.id === setup.id)
      )
        throw new Error(`Duplicate panel service: ${setup.id}`)
      definitions.push({
        id: setup.id,
        uses: setup.uses,
        query,
        ...(setup.automatic && { automatic: true }),
      })
      queryLayers.push(setup.layer)
    }
    const services = Object.keys(table).map((name) => {
      const spec = table[name]
      if (!validId(name) || !spec || typeof spec.run !== "function" || !spec.uses)
        throw new Error(`Invalid command: ${id}/${name}`)
      if (spec.mode !== undefined && !["concurrent", "switch", "queue"].includes(spec.mode))
        throw new Error(`Invalid command mode: ${id}/${name}`)
      const targets = [...new Set(spec.invalidates)]
      const holds = targets.map((target) => {
        if (!options.queries?.some((query) => Object.is(query, target)))
          throw new Error(`Undeclared query for ${id}/${name}`)
        return target[querySetup].hold
      })
      const key = `${id}/${name}` as const
      // No args defaults to the empty field set in both Command.Service and AsArgs.
      const service = Command.Service<Service<typeof key>>()(key, {
        args: (spec.args ?? {}) as AsArgs<A[string]>,
        success: message,
        mode: spec.mode,
        invalidates: () => targets,
        optimistic: () => holds,
      })
      if (spec.afterRefetch !== undefined) {
        const budget = Duration.fromInput(spec.afterRefetch)
        if (
          budget._tag === "None" ||
          Number.isNaN(spec.afterRefetch) ||
          Duration.isNegative(budget.value)
        )
          throw new Error(`Invalid afterRefetch duration: ${key}`)
        const issue = service.make
        service.make = (...args) => Command.afterRefetch(issue(...args), budget.value)
      }
      definitions.push({
        id: key,
        uses: spec.uses,
        run: spec.run,
        ...(spec.automatic && { automatic: true }),
        ...(targets.length && { invalidates: targets.map((target) => target[querySetup].id) }),
      })
      const build = granted(key, spec.uses).pipe(
        Effect.map(
          (api) => (args: Command.ArgsOf<AsArgs<A[string]>>) =>
            Effect.suspend(() => spec.run(api, args)).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.failCause(cause)
                  : Effect.succeed(onDefect(name)),
              ),
            ),
        ),
      )
      layers.push(service.toLayer(build))
      return [name, service]
    })
    const subscriptions = Object.keys(streams).map((name) => {
      const spec = streams[name]
      if (!validId(name) || !spec || typeof spec.stream !== "function" || !spec.uses)
        throw new Error(`Invalid subscription: ${id}/${name}`)
      const key = `${id}/${name}` as const
      if (definitions.some((item) => item.id === key))
        throw new Error(`Duplicate panel service: ${key}`)
      definitions.push({ id: key, uses: spec.uses, run: spec.stream, subscription: true })
      const service = Context.Service<Service<typeof key>, Stream.Stream<M["Type"]>>(key)
      layers.push(
        Layer.effect(
          service,
          Effect.map(granted(key, spec.uses), (api) =>
            Stream.suspend(() => spec.stream(api)).pipe(
              Stream.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Stream.failCause(cause)
                  : Stream.succeed(onDefect(name)),
              ),
            ),
          ),
        ),
      )
      return [name, Subscription.make(key, Stream.unwrap(service))] as const
    })
    const mounts = Object.entries(options.services ?? {}).map(([name, binding]) => {
      if (!validId(name) || binding?.[Binding.mountable] !== true)
        throw new Error(`Invalid mount service: ${id}/${name}`)
      const key = `${id}/${name}` as const
      if (definitions.some((item) => item.id === key))
        throw new Error(`Duplicate panel service: ${key}`)
      const uses = { [name]: binding }
      definitions.push({ id: key, uses, service: true })
      const service = Context.Service<Service<typeof key>, unknown>(key)
      layers.push(
        Layer.effect(
          service,
          Effect.map(granted(key, uses), (api) => api[name]),
        ),
      )
      return [name, service] as const
    })
    const layer = Layer.mergeAll(Layer.empty, ...layers, ...queryLayers)
    // The loop created one service per key. Object.fromEntries loses that correspondence.
    return Object.assign(Object.fromEntries([...services, ...subscriptions, ...mounts]), {
      [wiring]: { id, owner, message, definitions, layer },
    }) as unknown as Services<
      H,
      Id,
      M,
      keyof U & string,
      A,
      Q[number]["Identifier"],
      keyof S & string,
      B
    >
  }

  function implement<
    M extends Schema.Top,
    R,
    Name extends string,
    Model,
    Events,
    V extends View.Elements,
    L,
  >({
    commands,
    component,
    prepare,
  }: PanelInput<Id, H, M, R, Name, Model, Events, V, L> & {
    /**
     * Storage the page needs at once. A startup script begins this work while the page's own script
     * loads. List only bindings that the page's commands, subscriptions or services use.
     */
    readonly prepare?: readonly Preparable<H>[]
  }): PanelImplementation<typeof component, R, H> {
    const setup = componentTable(id, owner, commands, component)
    const { definitions, layer } = setup
    return new PanelImplementation(owner, component, commands, definitions, layer, prepare)
  }

  return { commands, implement }
}

export interface PopupProps {
  readonly title: string
  readonly entry: string
  readonly styles?: readonly string[]
  /** Put modules that the page imports dynamically in files of their own. */
  readonly lazyModules?: boolean
}

/** Declare a toolbar popup. Its entry default-exports the result of panel.implement. */
export function Popup<const Id extends string>(id: Id, props: PopupProps) {
  const panel = make(
    "Browser.Popup",
    id,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (!validId(id) || !props.title.trim() || !props.entry.trim())
        return yield* new PlanError({ message: `Invalid popup: ${id}` })
      if (graph.popups.size)
        return yield* new PlanError({ message: "Only one popup can own the toolbar action" })
      graph.popups.set(id, {
        id,
        title: props.title,
        entry: props.entry,
        styles: props.styles ?? [],
        ...(props.lazyModules && { lazyModules: true }),
        declaration: panel,
        bindings: [],
      })
    }),
  )
  return Object.assign(panel, panelMethods(id, panel, "popup"), {
    command,
    mount: (run: Mount) => new MountImplementation(panel, run),
  })
}

/** Add worker queries and mutations without bundling their runtime into portable popups. */
export function ChromePopup<const Id extends string>(id: Id, props: PopupProps) {
  const panel = Popup(id, props)
  return Object.assign(panel, { query: queries(id, panel), mutation })
}
