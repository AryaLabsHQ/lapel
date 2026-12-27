import { Effect, Exit, Layer, type Schema, Scope } from "effect"
import type { View } from "effect/ui"
import { BrowserHost } from "effect/ui/html"
import { Bindings, type Resolved, resolve, type Uses } from "../binding.ts"
import { ContentLifetime, start } from "../browser/startup.ts"
import { validId } from "../resource.ts"
import type { Startup } from "./entry.ts"
import { HostImplementation } from "./host.ts"
import { CommandGrants, commandTable, type PanelInput, panelMethods } from "./panel.ts"

export interface ShadowMount {
  readonly type: "shadow"
  /** An autonomous custom element name such as "example-overlay". */
  readonly host: string
  readonly root: string
  /** CSS text imported with { type: "text" }. */
  readonly styles?: readonly string[]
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

const mounts = Symbol.for("lapel:shadow-mounts")
type Page = Document & { [mounts]?: Map<string, () => void> }

function attach(
  page: Page,
  mount: ShadowMount,
  close: () => void,
  render: (root: HTMLElement) => Startup,
): Startup {
  return Effect.gen(function* () {
    const host = page.createElement(mount.host)
    const inline = mount.placement === "inline"
    const style = host.style
    style.setProperty("all", "initial", "important")
    style.setProperty("display", "block", "important")
    if (!inline) {
      style.setProperty("position", "fixed", "important")
      style.setProperty("inset", "0", "important")
    }
    style.setProperty(
      "pointer-events",
      mount.pointerEvents ?? (inline ? "auto" : "none"),
      "important",
    )
    style.setProperty("z-index", String(mount.zIndex ?? 2147483000), "important")
    const shadow = host.attachShadow({ mode: mount.mode ?? "open" })
    for (const text of mount.styles ?? []) {
      const sheet = page.createElement("style")
      sheet.textContent = text
      shadow.append(sheet)
    }
    const root = page.createElement("div")
    root.id = mount.root
    shadow.append(root)
    // Observe just the parent chain. Busy pages can mutate thousands of descendants every second.
    const observer = new MutationObserver(() => {
      if (!host.isConnected || host.parentNode !== page.body || root.parentNode !== shadow) close()
    })
    const detach = Effect.sync(() => {
      observer.disconnect()
      host.remove()
    })
    page.body.append(host)
    for (const parent of [page, page.documentElement, page.body, shadow])
      observer.observe(parent, { childList: true })
    // Remove the visible host before waiting for any component finalizers.
    yield* render(root).pipe(Effect.ensuring(Effect.addFinalizer(() => detach)))
  })
}

/** The entry owns its mount, including any pending wait for document.body at document_start. */
function mountShadow(
  id: string,
  mount: ShadowMount,
  lifetime: ContentLifetime["Service"] | undefined,
  render: (root: HTMLElement) => Startup,
): Startup {
  return Effect.gen(function* () {
    const page: Page = document
    page[mounts] ??= new Map()
    const current = page[mounts]
    current.get(id)?.()
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential")
    // Release the entry's own revocation timer too. A standalone setup only owns its child scope.
    const close =
      lifetime?.close ??
      (() => {
        Effect.runFork(Scope.close(scope, Exit.void))
      })
    current.set(id, close)
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        if (current.get(id) === close) current.delete(id)
      }),
    )
    const run = attach(page, mount, close, render)
    if (page.body) return yield* Scope.provide(run, scope)
    const ready = new MutationObserver(() => {
      if (!page.body) return
      ready.disconnect()
      if (current.get(id) !== close || (lifetime && !lifetime.active())) return
      try {
        start(run, scope)
      } catch (error) {
        close()
        throw error
      }
    })
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => ready.disconnect()),
    )
    ready.observe(page, { childList: true, subtree: true })
  })
}

export function shadowMethods<const Id extends string>(id: Id, owner: object) {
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
              yield* BrowserHost.mountEffect(implementation.component, {}, root, {
                head: false,
              }).pipe(Effect.provideContext(services))
            }),
          )
        }),
      undefined,
      true,
    )
  }
  return { commands: panel.commands, implement }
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
