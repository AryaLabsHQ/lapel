import { Cause, Context, Duration, Effect, Layer, type Schema } from "effect"
import { Command, Component, type View } from "effect/ui"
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

type Empty = Record<never, never>
type AsArgs<A> = unknown extends A ? Empty : A extends Command.ArgsInput ? A : never
type Host = "popup" | "content"

type CommandSpec<
  H extends Host,
  U extends Binding.Uses<H>,
  A extends Command.ArgsInput,
  Message,
> = {
  readonly uses: U
  readonly args?: A
  readonly mode?: Command.Mode
  readonly invalidates?: readonly MutationTarget[]
  readonly afterRefetch?: Duration.Input
  readonly run: (
    api: Binding.Resolved<U, H>,
    args: Command.ArgsOf<A>,
  ) => Effect.Effect<Message, never, Command.FrameworkService>
}

// Effect UI tracks each service as a distinct requirement of the component.
declare const identity: unique symbol
type Service<Key extends string> = { readonly [identity]: Key }

interface Definition<H extends Host> {
  readonly id: string
  readonly uses: Binding.Uses<H>
  readonly run?: object
  readonly query?: object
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
> = Commands<Id, M, Service<`${Id}/${K}`> | Q, H> & {
  readonly [Name in K]: Command.Service<
    Service<`${Id}/${Name}`>,
    `${Id}/${Name}`,
    Command.ArgsOf<AsArgs<A[Name]>>,
    M,
    false
  >
}

export class PanelImplementation<C, R, H extends Host = "popup"> implements Wiring<R, H> {
  constructor(
    readonly owner: object,
    readonly component: C,
    readonly commands: object,
    readonly definitions: readonly Definition<H>[],
    readonly layer: Layer.Layer<R, never, Binding.Bindings>,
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
> {
  readonly commands: Commands<Id, M, R, H>
  readonly component: Component.Members<
    Name,
    Empty,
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
  function commands<
    M extends Schema.Top,
    const U extends Record<string, Uses> = Empty,
    const A extends Record<string, unknown> = Empty,
    const Q extends readonly (H extends "popup" ? PanelQuery<Id> : never)[] = readonly [],
  >(
    message: M,
    // Infer uses and args separately so each handler sees its own decoded inputs.
    table: {
      readonly [K in keyof U]: CommandSpec<H, U[K], AsArgs<A[K & string]>, NoInfer<M["Type"]>>
    } & {
      readonly [K in keyof A]: { readonly uses: Uses; readonly args?: A[K]; readonly run: unknown }
    },
    options: {
      readonly onDefect: (command: keyof U & string) => NoInfer<M["Type"]>
      readonly queries?: Q
    },
  ): Services<H, Id, M, keyof U & string, A, Q[number]["Identifier"]> {
    if (typeof options?.onDefect !== "function")
      throw new Error(`${id} needs an onDefect message handler`)
    const definitions: Definition<H>[] = []
    const layers: Layer.Layer<Service<`${Id}/${keyof U & string}`>, never, Binding.Bindings>[] = []
    const queryLayers: Layer.Layer<never, never, Binding.Bindings>[] = []
    for (const query of options.queries ?? []) {
      const setup = query?.[querySetup]
      if (host !== "popup" || setup?.owner !== owner)
        throw new Error(`${id} requires its own queries`)
      if (
        Object.hasOwn(table, setup.id.slice(id.length + 1)) ||
        definitions.some((item) => item.id === setup.id)
      )
        throw new Error(`Duplicate panel service: ${setup.id}`)
      definitions.push({ id: setup.id, uses: setup.uses, query })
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
        ...(targets.length && { invalidates: targets.map((target) => target[querySetup].id) }),
      })
      const build = CommandGrants.use((grants) =>
        Binding.resolve(spec.uses, host).pipe(
          Effect.updateService(Binding.Bindings, (access) =>
            grants && access.mode === "live"
              ? { ...access, allowed: grants.get(key) ?? new Set<string>() }
              : access,
          ),
        ),
      ).pipe(
        Effect.map(
          (api) => (args: Command.ArgsOf<AsArgs<A[string]>>) =>
            Effect.suspend(() => spec.run(api, args)).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.failCause(cause)
                  : Effect.succeed(options.onDefect(name)),
              ),
            ),
        ),
      )
      layers.push(service.toLayer(build))
      return [name, service]
    })
    const layer = Layer.mergeAll(Layer.empty, ...layers, ...queryLayers)
    // The loop created one service per key. Object.fromEntries loses that correspondence.
    return Object.assign(Object.fromEntries(services), {
      [wiring]: { id, owner, message, definitions, layer },
    }) as Services<H, Id, M, keyof U & string, A, Q[number]["Identifier"]>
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
  }: PanelInput<Id, H, M, R, Name, Model, Events, V, L>): PanelImplementation<
    typeof component,
    R,
    H
  > {
    const setup = commandTable(id, owner, commands)
    if (!Component.isComponent(component) || !Object.is(component.message, setup.message))
      throw new Error(
        `${id} requires its own command table and a component with the same message schema`,
      )
    return new PanelImplementation(owner, component, commands, setup.definitions, setup.layer)
  }

  return { commands, implement }
}

export interface PopupProps {
  readonly title: string
  readonly entry: string
  readonly styles?: readonly string[]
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
