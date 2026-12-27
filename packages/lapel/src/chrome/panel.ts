import { Cause, Effect, Layer, type Schema } from "effect"
import { Command, Component, type View } from "effect/ui"
import type { BrowserHost, Html } from "effect/ui/html"
import * as Binding from "../binding.ts"
import { make, PlanError, Registry, validId } from "../resource.ts"
import type { Mount, PopupSetup } from "./popup.ts"

type Empty = Record<never, never>
type AsArgs<A> = unknown extends A ? Empty : A extends Command.ArgsInput ? A : never
type Uses = Binding.Uses<"popup">

type CommandSpec<U extends Uses, A extends Command.ArgsInput, Message> = {
  readonly uses: U
  readonly args?: A
  readonly run: (
    api: Binding.Resolved<U, "popup">,
    args: Command.ArgsOf<A>,
  ) => Effect.Effect<Message, never, Command.FrameworkService>
}

// Effect UI tracks each service as a distinct requirement of the component.
declare const identity: unique symbol
type Service<Key extends string> = { readonly [identity]: Key }

interface Definition {
  readonly id: string
  readonly uses: Uses
}

interface Wiring<R> {
  readonly owner: object
  readonly layer: Layer.Layer<R, never, Binding.Bindings>
  readonly definitions: readonly Definition[]
}

const wiring = Symbol("lapel/PanelCommands")
interface Commands<Id extends string, M extends Schema.Top, R> {
  readonly [wiring]: Wiring<R> & { readonly id: Id; readonly message: M }
}

type Services<
  Id extends string,
  M extends Schema.Top,
  K extends string,
  A extends Record<string, unknown>,
> = Commands<Id, M, Service<`${Id}/${K}`>> & {
  readonly [Name in K]: Command.Service<
    Service<`${Id}/${Name}`>,
    `${Id}/${Name}`,
    Command.ArgsOf<AsArgs<A[Name]>>,
    M,
    false
  >
}

export class PanelImplementation<C, R> implements Wiring<R> {
  constructor(
    readonly owner: object,
    readonly component: C,
    readonly commands: object,
    readonly definitions: readonly Definition[],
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

function panelMethods<const Id extends string>(id: Id, owner: object) {
  function commands<
    M extends Schema.Top,
    const U extends Record<string, Uses> = Empty,
    const A extends Record<string, unknown> = Empty,
  >(
    message: M,
    // Infer uses and args separately so each handler sees its own decoded inputs.
    table: {
      readonly [K in keyof U]: CommandSpec<U[K], AsArgs<A[K & string]>, NoInfer<M["Type"]>>
    } & {
      readonly [K in keyof A]: { readonly uses: Uses; readonly args?: A[K]; readonly run: unknown }
    },
    options: { readonly onDefect: (command: keyof U & string) => NoInfer<M["Type"]> },
  ): Services<Id, M, keyof U & string, A> {
    if (typeof options?.onDefect !== "function")
      throw new Error(`${id} needs an onDefect message handler`)
    const definitions: Definition[] = []
    const layers: Layer.Layer<Service<`${Id}/${keyof U & string}`>, never, Binding.Bindings>[] = []
    const services = Object.keys(table).map((name) => {
      const spec = table[name]
      if (!validId(name) || !spec || typeof spec.run !== "function" || !spec.uses)
        throw new Error(`Invalid command: ${id}/${name}`)
      const key = `${id}/${name}` as const
      // No args defaults to the empty field set in both Command.Service and AsArgs.
      const service = Command.Service<Service<typeof key>>()(key, {
        args: (spec.args ?? {}) as AsArgs<A[string]>,
        success: message,
      })
      definitions.push({ id: key, uses: spec.uses })
      const build = Binding.resolve(spec.uses, "popup").pipe(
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
    const layer = Layer.mergeAll(Layer.empty, ...layers)
    // The loop created one service per key. Object.fromEntries loses that correspondence.
    return Object.assign(Object.fromEntries(services), {
      [wiring]: { id, owner, message, definitions, layer },
    }) as Services<Id, M, keyof U & string, A>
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
  }: {
    readonly commands: Commands<Id, M, R>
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
  }): PanelImplementation<typeof component, R> {
    const setup = commands[wiring]
    if (
      setup.owner !== owner ||
      !Component.isComponent(component) ||
      !Object.is(component.message, setup.message)
    )
      throw new Error(
        `${id} requires its own command table and a component with the same message schema`,
      )
    return new PanelImplementation(owner, component, commands, setup.definitions, setup.layer)
  }

  return { commands, implement, mount: (run: Mount) => new MountImplementation(owner, run) }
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
  return Object.assign(panel, panelMethods(id, panel))
}
