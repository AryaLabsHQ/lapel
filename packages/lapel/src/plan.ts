import { Cause, Effect, Exit } from "effect"
import { manifestFor, type PopupRegistration, type ScriptRegistration } from "./chrome/manifest.ts"
import type { Definition } from "./extension.ts"
import { createRegistry, PlanError, Registry, Resource, validId } from "./resource.ts"

export { PlanError } from "./resource.ts"

export interface CommandPlan {
  readonly name: string
  readonly action: string
  readonly file: string
}

export type MenuContext = "page" | "frame" | "selection"

export interface MenuPlan extends CommandPlan {
  readonly title: string
  readonly contexts: readonly [MenuContext, ...MenuContext[]]
}

export interface ActionPlan {
  readonly remote: boolean
  readonly id: string
  readonly exportName: string
  readonly bindings: readonly string[]
}

export interface ScriptPlan {
  readonly id: string
  readonly entry: string
  readonly file: string
  readonly actions: readonly ActionPlan[]
}

export interface Edge {
  readonly from: string
  readonly operation: string
  readonly to: string
}

export interface PopupPlan extends Omit<PopupRegistration, "declaration"> {
  readonly exportName: string
}

export interface Plan {
  readonly popup?: PopupPlan
  readonly manifest: chrome.runtime.ManifestV3
  readonly menus: readonly MenuPlan[]
  readonly commands: readonly CommandPlan[]
  readonly scripts: readonly ScriptPlan[]
  readonly permissions: Readonly<Record<string, readonly string[]>>
  readonly bindings: readonly Edge[]
  readonly resources: readonly { readonly id: string; readonly type: string }[]
}

const loadEntry = ({ entry, id }: { readonly entry: string; readonly id: string }) =>
  Effect.tryPromise({
    try: async (): Promise<Record<string, unknown>> => {
      if (new URL(entry).protocol !== "file:")
        throw new Error("Expected import.meta.url from a local module")
      return import(entry)
    },
    catch: (cause) =>
      new PlanError({
        message: `Could not load entry for ${id} at ${entry}: ${cause}`,
        cause,
      }),
  })

function namedExport(
  loaded: Record<string, unknown>,
  declaration: object,
  id: string,
  entry: string,
) {
  const names = Object.keys(loaded).filter(
    (key) => loaded[key] === declaration && key !== "default",
  )
  const [name] = names
  return names.length === 1 && name && /^[A-Za-z_$][\w$]*$/.test(name)
    ? Effect.succeed(name)
    : Effect.fail(
        new PlanError({
          message: `${id} needs exactly one named export in ${entry} (found ${names.length})`,
        }),
      )
}

function register(
  graph: Registry["Service"],
  resource: Definition["roots"],
): Effect.Effect<void, PlanError> {
  const exit = Effect.runSyncExit(Effect.provideService(resource, Registry, graph))
  if (Exit.isSuccess(exit)) return Effect.void
  const cause = Cause.squash(exit.cause)
  return Effect.fail(
    cause instanceof PlanError
      ? cause
      : new PlanError({
          message: `Failed to plan ${graph.namespace}. Setup must run synchronously. ${cause}`,
          cause,
        }),
  )
}

const scriptPlan = (graph: Registry["Service"], invoked: ReadonlySet<string>) =>
  Effect.fn("Lapel.script")(function* (script: ScriptRegistration) {
    const loaded = yield* loadEntry(script)
    // A popup imports only contracts. Resolve each implementation in its content entry at build time.
    for (const [id, contract] of script.contracts) {
      const implementations = Object.values(loaded).filter(
        (value) => value instanceof Resource && "contract" in value && value.contract === contract,
      )
      const [implementation] = implementations
      if (implementations.length !== 1 || !(implementation instanceof Resource)) {
        return yield* new PlanError({
          message: `${id} needs one exported implementation of its shared contract in ${script.entry}`,
        })
      }
      yield* register(graph, implementation)
    }
    const actions: ActionPlan[] = []
    for (const [id, { declaration, bindings }] of script.actions) {
      const exportName = yield* namedExport(loaded, declaration, `Action ${id}`, script.entry)
      actions.push({
        id,
        exportName,
        bindings,
        remote: invoked.has(id) || script.contracts.has(id),
      })
    }
    return { id: script.id, entry: script.entry, file: script.file, actions: actions.sort(byId) }
  })

const popupPlan = Effect.fn("Lapel.popup")(function* ({
  declaration,
  ...popup
}: PopupRegistration) {
  const loaded = yield* loadEntry(popup)
  const exportName = yield* namedExport(loaded, declaration, `Popup ${popup.id}`, popup.entry)
  return { ...popup, exportName }
})

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byId = (a: { id: string }, b: { id: string }) => compare(a.id, b.id)

export const plan: (definition: Definition) => Effect.Effect<Plan, PlanError> = Effect.fn(
  "Lapel.plan",
)(function* (definition: Definition) {
  if (!validId(definition.id))
    return yield* new PlanError({ message: `Invalid extension id: ${definition.id}` })
  const graph = createRegistry(definition.id)
  yield* register(graph, definition.roots)
  const [panel] = graph.popups.values()
  const popup = panel ? yield* popupPlan(panel) : undefined
  const menus = [...graph.menus.values()].sort((a, b) => compare(a.name, b.name))
  const commands = [...graph.commands.values()]
    .map((c) => c.route)
    .sort((a, b) => compare(a.name, b.name))
  const invoked = new Set([...commands, ...menus].map((route) => route.action))
  const scripts = yield* Effect.forEach(
    [...graph.scripts.values()]
      .filter((s) => s.actions.size > 0 || s.contracts.size > 0)
      .sort(byId),
    scriptPlan(graph, invoked),
  )
  const manifest = yield* manifestFor(definition.metadata, graph)
  if (new Set(scripts.map((s) => s.file.toLowerCase())).size < scripts.length) {
    return yield* new PlanError({
      message: "Content script filenames must be unique ignoring case",
    })
  }
  const permissions = Object.fromEntries(
    [...graph.permissions]
      .sort(([a], [b]) => compare(a, b))
      .map(([id, reasons]) => [id, [...reasons].sort()]),
  )
  const bindings = [...graph.edges.values()].sort(
    (a, b) => compare(a.from, b.from) || compare(a.operation, b.operation) || compare(a.to, b.to),
  )
  const resources = [...graph.nodes].map(([id, { type }]) => ({ id, type })).sort(byId)
  return {
    ...(popup && { popup }),
    manifest,
    scripts,
    commands,
    menus,
    resources,
    permissions,
    bindings,
  } satisfies Plan
})
