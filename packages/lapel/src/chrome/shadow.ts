import { Cause, type Context, Effect, Layer, type Schema, type Scope } from "effect"
import type { View } from "effect/ui"
import { Bindings, type Resolved, resolve, type Uses } from "../binding.ts"
import { ContentLifetime } from "../browser/startup.ts"
import { validId } from "../resource.ts"
import { OverlayFixtures, OverlayImplementation, ShadowRenderer, type Startup } from "./host.ts"
import {
  CommandGrants,
  commandTable,
  componentTable,
  type PanelInput,
  panelMethods,
} from "./panel.ts"
import { type AutomaticContentScriptProps, automaticHost } from "./script.ts"

export interface ShadowMount {
  readonly type: "shadow"
  /** An autonomous custom element name such as "example-overlay". */
  readonly host: string
  readonly root: string
  /** CSS text imported with { type: "text" }. */
  readonly styles?: readonly string[]
  /** Closed by default. "open" lets page scripts inspect and modify the widget. */
  readonly mode?: ShadowRootMode
  /** "page" shows the overlay in place of the page's content and restores it on close. */
  readonly placement?: "viewport" | "inline" | "page"
  readonly pointerEvents?: "none" | "auto"
  readonly zIndex?: number
}

function validate(id: string, mount: ShadowMount) {
  if (
    mount?.type !== "shadow" ||
    typeof mount.host !== "string" ||
    !/^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/.test(mount.host) ||
    typeof mount.root !== "string" ||
    !validId(mount.root) ||
    (mount.mode !== undefined && !["open", "closed"].includes(mount.mode)) ||
    (mount.placement !== undefined && !["viewport", "inline", "page"].includes(mount.placement)) ||
    (mount.pointerEvents !== undefined && !["auto", "none"].includes(mount.pointerEvents)) ||
    (mount.zIndex !== undefined && !Number.isSafeInteger(mount.zIndex)) ||
    (mount.styles !== undefined &&
      (!Array.isArray(mount.styles) || mount.styles.some((css) => typeof css !== "string")))
  )
    throw new Error(`Invalid shadow mount for ${id}`)
}

/** Name the error and its code locations. Its message can quote the page or stored data. */
function describeCause(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause)
  if (!(error instanceof Error)) return "unknown failure"
  const { name, message, stack = "" } = error
  const frames = stack
    .slice(message ? stack.indexOf(message) + message.length : 0)
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
  return [/^[\w$./-]{1,80}$/.test(name) ? name : "Error", ...frames.slice(0, 5)].join("\n")
}

/** A broken replacement must not leave the reader with a blank page. */
const renderOptions = (mount: ShadowMount, unmount: () => void) => ({
  head: false as const,
  ...(mount.placement === "page" && {
    fallback: <A>(_: unknown, h: { text(value: string): A }) => {
      queueMicrotask(unmount)
      return h.text("")
    },
  }),
})

type Access = Bindings["Service"]
type Services<R> = Effect.Effect<Context.Context<R>, never, Scope.Scope>
type Renderer = ShadowRenderer["Service"]

/** A document-scoped Effect UI resource with an automatic isolated entry. */
export function Overlay<const Id extends string>(id: Id, props: AutomaticContentScriptProps) {
  if (props.injection !== "automatic" || props.world !== "isolated" || props.actions !== undefined)
    throw new Error(
      "An overlay requires automatic injection in the isolated world and a command table",
    )
  const owner = automaticHost(id, props)
  const panel = panelMethods(id, owner, "content")

  function entry<M extends Schema.Top, R>(
    { mount, commands }: Pick<OverlayInput<Id, M, R>, "mount" | "commands">,
    start: { readonly uses: Uses<"content">; readonly run: object } | undefined,
    launch: (
      renderer: Renderer,
      services: Services<R>,
      access: Access & { readonly content?: ContentLifetime["Service"] },
    ) => Startup,
  ) {
    validate(id, mount)
    const table = commandTable(id, owner, commands)
    const startId = `${id}/start`
    return new OverlayImplementation(
      owner,
      [
        ...(start ? [{ id: startId, kind: "start" as const, ...start }] : []),
        ...table.definitions.map((definition) => ({ ...definition, kind: "command" as const })),
      ],
      (entries) =>
        Effect.gen(function* () {
          const renderer = yield* Effect.serviceOption(ShadowRenderer)
          if (renderer._tag === "None") throw new Error("Missing overlay renderer")
          const lifetime = yield* Effect.serviceOption(ContentLifetime)
          const fixtures = yield* OverlayFixtures
          const access = {
            mode: "live" as const,
            host: "content" as const,
            scriptId: id,
            allowed: new Set(
              entries.find((entry) => entry.kind === "start" && entry.id === startId)?.bindings,
            ),
            ...(lifetime._tag === "Some" && { content: lifetime.value }),
            ...(fixtures && { overrides: fixtures.overrides }),
          }
          const grants = new Map(
            entries
              .filter((entry) => entry.kind === "command")
              .map((entry) => [entry.id, new Set(entry.bindings)]),
          )
          const services = Layer.build(table.layer).pipe(
            Effect.provideService(CommandGrants, grants),
            Effect.provideService(Bindings, access),
          )
          yield* launch(renderer.value, services, access)
        }),
      undefined,
      true,
    )
  }

  function implementPrepared<
    M extends Schema.Top,
    R,
    Name extends string,
    P,
    Model,
    Events,
    V extends View.Elements,
    L,
    const U extends Uses<"content">,
  >(options: PreparedInput<PanelInput<Id, "content", M, R, Name, Model, Events, V, L, P>, U, P>) {
    const { mount, commands, component, uses, prepare } = options
    componentTable(id, owner, commands, component)
    return entry({ mount, commands }, { uses, run: prepare }, (renderer, services, access) =>
      Effect.gen(function* () {
        const api = yield* resolve(uses, "content").pipe(Effect.provideService(Bindings, access))
        const close = () => access.content?.close()
        const fixtures = yield* OverlayFixtures
        const start = Effect.gen(function* () {
          const props = yield* prepare(api)
          if (props === null) return close()
          if (access.content && !access.content.active()) return
          yield* renderer.mountShadow(id, mount, access.content, (root, unmount) =>
            Effect.gen(function* () {
              yield* renderer
                .renderComponent(
                  component,
                  Effect.succeed(props),
                  root,
                  renderOptions(mount, unmount),
                )
                .pipe(Effect.provideContext(yield* services))
            }),
          )
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void
            const failure = `Overlay ${id} could not start: ${describeCause(cause)}`
            fixtures?.failed(failure)
            close()
            return Effect.logError(failure)
          }),
        )
        // Registration ends on this turn. Preparation can wait for storage or the page.
        yield* Effect.forkScoped(start, { startImmediately: true })
      }),
    )
  }

  function implementDirect<
    M extends Schema.Top,
    R,
    Name extends string,
    Model,
    Events,
    V extends View.Elements,
    L,
    const U extends Uses<"content">,
  >(options: ShadowInput<PanelInput<Id, "content", M, R, Name, Model, Events, V, L>, U>) {
    const { mount, commands } = options
    if (!hasFactory(options)) panel.implement({ commands, component: options.component })
    const start = hasFactory(options) ? { uses: options.uses, run: options.component } : undefined
    return entry({ mount, commands }, start, (renderer, services, access) =>
      renderer.mountShadow(id, mount, access.content, (root, unmount) =>
        Effect.gen(function* () {
          const component = hasFactory(options)
            ? options.component(
                yield* resolve(options.uses, "content").pipe(
                  Effect.provideService(Bindings, access),
                ),
              )
            : options.component
          const implementation = panel.implement({ commands, component })
          yield* renderer
            .renderComponent(implementation.component, {}, root, renderOptions(mount, unmount))
            .pipe(Effect.provideContext(yield* services))
        }),
      ),
    )
  }

  /** Decide whether to mount. The page is untouched until prepare returns the component's props. */
  function implement<
    M extends Schema.Top,
    R,
    Name extends string,
    P,
    Model,
    Events,
    V extends View.Elements,
    L,
    const U extends Uses<"content">,
  >(
    options: PreparedInput<PanelInput<Id, "content", M, R, Name, Model, Events, V, L, P>, U, P>,
  ): OverlayImplementation<Model, NoInfer<M["Type"]>, Events, P>
  function implement<
    M extends Schema.Top,
    R,
    Name extends string,
    Model,
    Events,
    V extends View.Elements,
    L,
    const U extends Uses<"content">,
  >(
    options: ShadowInput<PanelInput<Id, "content", M, R, Name, Model, Events, V, L>, U>,
  ): OverlayImplementation<Model, NoInfer<M["Type"]>, Events, Record<never, never>>
  function implement(options: object) {
    // The overloads above already matched the input to one of these shapes.
    return "prepare" in options
      ? implementPrepared(options as Parameters<typeof implementPrepared>[0])
      : implementDirect(options as Parameters<typeof implementDirect>[0])
  }
  return Object.assign(owner, { commands: panel.commands, implement })
}

type OverlayInput<Id extends string, M extends Schema.Top, R> = {
  readonly mount: ShadowMount
} & Pick<
  PanelInput<Id, "content", M, R, string, unknown, unknown, View.Elements, unknown>,
  "commands"
>

type ShadowInput<
  Panel extends { readonly component: unknown; readonly commands: unknown },
  U extends Uses<"content">,
> = {
  readonly commands: Panel["commands"]
  readonly mount: ShadowMount
  readonly prepare?: never
} & (
  | { readonly uses?: never; readonly component: Panel["component"] }
  | { readonly uses: U; readonly component: (api: Resolved<U, "content">) => Panel["component"] }
)

type PreparedInput<
  Panel extends { readonly component: unknown; readonly commands: unknown },
  U extends Uses<"content">,
  P,
> = {
  readonly commands: Panel["commands"]
  readonly mount: ShadowMount
  readonly uses: U
  /** Return the component's props, or null to leave this page alone. */
  readonly prepare: (
    api: Resolved<U, "content">,
  ) => Effect.Effect<NoInfer<P> | null, never, Scope.Scope>
  readonly component: Panel["component"]
}

function hasFactory<
  P extends { readonly component: unknown; readonly commands: unknown },
  U extends Uses<"content">,
>(
  input: ShadowInput<P, U>,
): input is ShadowInput<P, U> & {
  readonly uses: U
  readonly component: (api: Resolved<U, "content">) => P["component"]
} {
  return input.uses !== undefined
}
