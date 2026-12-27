import { Effect, Layer, type Schema } from "effect"
import type { View } from "effect/ui"
import { Bindings, type Resolved, resolve, type Uses } from "../binding.ts"
import { ContentLifetime } from "../browser/startup.ts"
import { validId } from "../resource.ts"
import { HostImplementation, ShadowRenderer } from "./host.ts"
import { CommandGrants, commandTable, type PanelInput, panelMethods } from "./panel.ts"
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
  readonly placement?: "viewport" | "inline"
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
    (mount.placement !== undefined && !["viewport", "inline"].includes(mount.placement)) ||
    (mount.pointerEvents !== undefined && !["auto", "none"].includes(mount.pointerEvents)) ||
    (mount.zIndex !== undefined && !Number.isSafeInteger(mount.zIndex)) ||
    (mount.styles !== undefined &&
      (!Array.isArray(mount.styles) || mount.styles.some((css) => typeof css !== "string")))
  )
    throw new Error(`Invalid shadow mount for ${id}`)
}

/** A document-scoped Effect UI resource with an automatic isolated entry. */
export function Overlay<const Id extends string>(id: Id, props: AutomaticContentScriptProps) {
  if (props.injection !== "automatic" || props.actions !== undefined)
    throw new Error("An overlay requires automatic injection and a command table")
  const owner = automaticHost(id, props)
  const panel = panelMethods(id, owner, "content")
  function implement<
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
    validate(id, mount)
    const table = commandTable(id, owner, commands)
    const startId = `${id}/start`
    if (!hasFactory(options)) panel.implement({ commands, component: options.component })
    return new HostImplementation(
      owner,
      [
        ...(hasFactory(options)
          ? [{ id: startId, kind: "start" as const, uses: options.uses, run: options.component }]
          : []),
        ...table.definitions.map((definition) => ({ ...definition, kind: "command" as const })),
      ],
      (entries) =>
        Effect.gen(function* () {
          const renderer = yield* Effect.serviceOption(ShadowRenderer)
          if (renderer._tag === "None") throw new Error("Missing overlay renderer")
          const { mountShadow, renderComponent } = renderer.value
          const lifetime = yield* Effect.serviceOption(ContentLifetime)
          const access = {
            mode: "live" as const,
            host: "content" as const,
            scriptId: id,
            allowed: new Set(
              entries.find((entry) => entry.kind === "start" && entry.id === startId)?.bindings,
            ),
            ...(lifetime._tag === "Some" && { content: lifetime.value }),
          }
          const grants = new Map(
            entries
              .filter((entry) => entry.kind === "command")
              .map((entry) => [entry.id, new Set(entry.bindings)]),
          )
          yield* mountShadow(id, mount, access.content, (root) =>
            Effect.gen(function* () {
              const component = hasFactory(options)
                ? options.component(
                    yield* resolve(options.uses, "content").pipe(
                      Effect.provideService(Bindings, access),
                    ),
                  )
                : options.component
              const implementation = panel.implement({ commands, component })
              const services = yield* Layer.build(table.layer).pipe(
                Effect.provideService(CommandGrants, grants),
                Effect.provideService(Bindings, access),
              )
              yield* renderComponent(implementation.component, {}, root, {
                head: false,
              }).pipe(Effect.provideContext(services))
            }),
          )
        }),
      undefined,
      true,
    )
  }
  return Object.assign(owner, { commands: panel.commands, implement })
}

type ShadowInput<
  Panel extends { readonly component: unknown; readonly commands: unknown },
  U extends Uses<"content">,
> = {
  readonly commands: Panel["commands"]
  readonly mount: ShadowMount
} & (
  | { readonly uses?: never; readonly component: Panel["component"] }
  | { readonly uses: U; readonly component: (api: Resolved<U, "content">) => Panel["component"] }
)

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
