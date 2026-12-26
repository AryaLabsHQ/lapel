import { Cause, Effect, Exit } from "effect"
import { manifestFor, type ScriptRegistration } from "./chrome/manifest.ts"
import type { Definition } from "./extension.ts"
import { createRegistry, PlanError, Registry, validId } from "./resource.ts"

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

export interface Plan {
  readonly manifest: chrome.runtime.ManifestV3
  readonly menus: readonly MenuPlan[]
  readonly commands: readonly CommandPlan[]
  readonly scripts: readonly ScriptPlan[]
  readonly permissions: Readonly<Record<string, readonly string[]>>
  readonly bindings: readonly Edge[]
  readonly resources: readonly { readonly id: string; readonly type: string }[]
}

const scriptPlan = Effect.fn("Lapel.script")(function* (script: ScriptRegistration) {
  const loaded = yield* Effect.tryPromise({
    try: async (): Promise<Record<string, unknown>> => {
      if (new URL(script.entry).protocol !== "file:")
        throw new Error("Expected import.meta.url from a local module")
      return import(script.entry)
    },
    catch: (cause) =>
      new PlanError({
        message: `Could not load entry for ${script.id} at ${script.entry}: ${cause}`,
        cause,
      }),
  })
  const actions: ActionPlan[] = []
  for (const [id, { declaration, bindings }] of script.actions) {
    const names = Object.keys(loaded).filter(
      (key) => loaded[key] === declaration && key !== "default",
    )
    const [exportName] = names
    if (names.length !== 1 || !exportName || !/^[A-Za-z_$][\w$]*$/.test(exportName)) {
      return yield* new PlanError({
        message: `Action ${id} needs exactly one named export in ${script.entry} (found ${names.length})`,
      })
    }
    actions.push({ id, exportName, bindings })
  }
  return { id: script.id, entry: script.entry, file: script.file, actions: actions.sort(byId) }
})

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byId = (a: { id: string }, b: { id: string }) => compare(a.id, b.id)

export const plan: (definition: Definition) => Effect.Effect<Plan, PlanError> = Effect.fn(
  "Lapel.plan",
)(function* (definition: Definition) {
  if (!validId(definition.id))
    return yield* new PlanError({ message: `Invalid extension id: ${definition.id}` })
  const graph = createRegistry(definition.id)
  // Registration is synchronous. Only resolving entry modules below can suspend.
  const roots = Effect.runSyncExit(Effect.provideService(definition.roots, Registry, graph))
  if (Exit.isFailure(roots)) {
    const cause = Cause.squash(roots.cause)
    return yield* cause instanceof PlanError
      ? cause
      : new PlanError({
          message: `Failed to plan ${definition.id}. Setup must run synchronously. ${cause}`,
          cause,
        })
  }
  const manifest = yield* manifestFor(definition.metadata, graph)
  const scripts = yield* Effect.forEach(
    [...graph.scripts.values()].filter((s) => s.actions.size > 0).sort(byId),
    scriptPlan,
  )
  if (new Set(scripts.map((s) => s.file.toLowerCase())).size < scripts.length) {
    return yield* new PlanError({
      message: "Content script filenames must be unique ignoring case",
    })
  }
  const menus = [...graph.menus.values()].sort((a, b) => compare(a.name, b.name))
  const commands = [...graph.commands.values()]
    .map((c) => c.route)
    .sort((a, b) => compare(a.name, b.name))
  const permissions = Object.fromEntries(
    [...graph.permissions]
      .sort(([a], [b]) => compare(a, b))
      .map(([id, reasons]) => [id, [...reasons].sort()]),
  )
  const bindings = [...graph.edges.values()].sort(
    (a, b) => compare(a.from, b.from) || compare(a.operation, b.operation) || compare(a.to, b.to),
  )
  const resources = [...graph.nodes].map(([id, { type }]) => ({ id, type })).sort(byId)
  return { manifest, scripts, commands, menus, resources, permissions, bindings } satisfies Plan
})
