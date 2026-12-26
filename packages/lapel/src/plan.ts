import { Cause, Effect, Exit } from "effect"
import { Table } from "./action.ts"
import * as Binding from "./binding.ts"
import { manifestFor, type PopupRegistration, type ScriptRegistration } from "./chrome/manifest.ts"
import { PanelImplementation } from "./chrome/panel.ts"
import type { Definition } from "./extension.ts"
import {
  createRegistry,
  type Declare,
  make,
  PlanError,
  Registry,
  Resource,
  validId,
} from "./resource.ts"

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
  readonly host?: "content" | "popup"
  readonly field?: string
  readonly from: string
  readonly operation: string
  readonly to: string
}

export interface PopupPlan extends Omit<PopupRegistration, "declaration"> {
  readonly commands?: readonly { readonly id: string; readonly bindings: readonly string[] }[]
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

// Keep live declarations out of the serializable plan and generated browser bundles.
export const declarations = new WeakMap<Plan, ReadonlyMap<string, object>>()

const resolveEntry = (entry: string, source?: string) =>
  Effect.try({
    try: () => new URL(entry, source).href,
    catch: (cause) =>
      new PlanError({
        message: `Invalid entry ${entry}. Use a file URL or set the extension source with Extension.at.`,
        cause,
      }),
  })

const loadEntry = ({ entry, id }: { readonly entry: string; readonly id: string }) =>
  Effect.tryPromise({
    try: async (): Promise<Record<string, unknown>> => {
      if (new URL(entry).protocol !== "file:")
        throw new Error("Expected import.meta.url from a local module")
      return import(entry)
    },
    catch: (cause) =>
      new PlanError({
        // Human-facing commands show the local cause. Machine diagnostics use only details.
        message: `Could not load entry for ${id} at ${entry}: ${cause}`,
        details: {
          code: "LAPEL_ENTRY_LOAD",
          resource: id,
          ...(entry.startsWith("file:") && { source: entry }),
        },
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

function register<A>(
  graph: Registry["Service"],
  resource: Declare<A>,
  source?: string,
): Effect.Effect<A, PlanError> {
  const exit = Effect.runSyncExit(Effect.provideService(resource, Registry, graph))
  if (Exit.isSuccess(exit)) return Effect.succeed(exit.value)
  const cause = Cause.squash(exit.cause)
  if (cause instanceof PlanError && cause.details && source) {
    return Effect.fail(
      new PlanError({
        message: cause.message,
        cause: cause.cause,
        details: { source, ...cause.details },
      }),
    )
  }
  return Effect.fail(
    cause instanceof PlanError
      ? cause
      : new PlanError({
          message: `Failed to plan ${graph.namespace}. Setup must run synchronously. ${cause}`,
          cause,
        }),
  )
}

function cycleIn(links: ScriptRegistration["locals"]) {
  const complete = new Set<string>()
  const visiting = new Set<string>()
  function visit(id: string): string[] | undefined {
    if (complete.has(id)) return
    if (visiting.has(id)) return [...visiting, id]
    visiting.add(id)
    for (const child of links.get(id) ?? []) {
      const cycle = visit(child)
      if (cycle) return cycle
    }
    visiting.delete(id)
    complete.add(id)
  }
  for (const id of links.keys()) {
    const cycle = visit(id)
    if (cycle) return cycle
  }
}

function* registerTable(
  graph: Registry["Service"],
  script: ScriptRegistration,
  table: Table,
  entry: string,
) {
  const invalid = (message: string) =>
    new PlanError({
      message: `${script.id}: ${message}`,
      details: { code: "LAPEL_ACTION_CONTRACT", source: entry, resource: script.id },
    })
  if (table.owner !== script.declaration)
    return yield* invalid("Expected the same content script declaration")
  if (table.issue) return yield* invalid(table.issue)

  // Validate every declaration independently of reachability. Only the actual graph below
  // contributes permissions, bindings, resources or receivers to the extension.
  const validation = createRegistry(graph.namespace)
  validation.identities = graph.identities
  for (const action of Object.values(table.actions)) {
    yield* register(validation, action, entry)
  }
  const all = validation.scripts.get(script.id)
  if (!all) return yield* invalid("Empty implementation table")
  const cycle = cycleIn(all.locals)
  if (cycle)
    return yield* new PlanError({
      message: `Circular action dependency: ${cycle.join(" → ")}`,
      details: { code: "LAPEL_BINDING_CYCLE", source: entry, resource: script.id, related: cycle },
    })
  const pending = new Set(script.contracts.keys())
  for (const id of pending) {
    const action = table.actions[id]
    if (!action || (script.contracts.has(id) && script.contracts.get(id) !== action.contract)) {
      return yield* invalid(`Missing or mismatched implementation of ${id}`)
    }
    yield* register(graph, action, entry)
    for (const child of script.locals.get(id) ?? []) pending.add(child)
  }
}

const scriptPlan = (graph: Registry["Service"], invoked: ReadonlySet<string>, source?: string) =>
  Effect.fn("Lapel.script")(function* (script: ScriptRegistration) {
    const entry = yield* resolveEntry(script.entry, source)
    const loaded = yield* loadEntry({ id: script.id, entry })
    const table = loaded.default
    if ("implement" in script.declaration && !(table instanceof Table)) {
      return yield* new PlanError({
        message: `Expected a default export from ${script.id}.implement in ${entry}`,
        details: { code: "LAPEL_ACTION_CONTRACT", source: entry, resource: script.id },
      })
    }
    if (table instanceof Table) {
      yield* registerTable(graph, script, table, entry)
    } else {
      // Internal transport fixtures also exercise independently exported handlers.
      for (const [id, contract] of script.contracts) {
        const implementations = Object.values(loaded).filter(
          (value) =>
            value instanceof Resource && "contract" in value && value.contract === contract,
        )
        const [implementation] = implementations
        if (implementations.length !== 1 || !(implementation instanceof Resource)) {
          return yield* new PlanError({
            message: `${id} needs one exported implementation of its shared contract in ${entry}`,
            details: { code: "LAPEL_ACTION_CONTRACT", source: entry, resource: id },
          })
        }
        yield* register(graph, implementation, entry)
      }
    }
    const actions: ActionPlan[] = []
    for (const [id, { declaration, bindings }] of script.actions) {
      const exportName =
        table instanceof Table
          ? "default"
          : yield* namedExport(loaded, declaration, `Action ${id}`, entry)
      actions.push({
        id,
        exportName,
        bindings,
        remote: invoked.has(id) || script.contracts.has(id),
      })
    }
    return { id: script.id, entry, file: script.file, actions: actions.sort(byId) }
  })

const popupPlan = Effect.fn("Lapel.popup")(function* (
  graph: Registry["Service"],
  { declaration, ...popup }: PopupRegistration,
  source?: string,
) {
  const loaded = yield* loadEntry(popup)
  if (!("implement" in declaration)) {
    const exportName = yield* namedExport(loaded, declaration, `Popup ${popup.id}`, popup.entry)
    return { ...popup, exportName }
  }
  const panel = loaded.default
  if (!(panel instanceof PanelImplementation) || panel.owner !== declaration) {
    return yield* new PlanError({
      details: { code: "LAPEL_POPUP_CONTRACT", resource: popup.id, source: popup.entry },
      message: `${popup.entry} must default-export ${popup.id}.implement from the same popup declaration`,
    })
  }
  const styles = []
  for (const path of popup.styles ?? []) {
    const style = yield* resolveEntry(path, source)
    const url = new URL(style)
    if (url.protocol !== "file:" || !url.pathname.endsWith(".css") || url.hash || url.search)
      return yield* new PlanError({ message: `Expected a local CSS file for ${popup.id}: ${path}` })
    styles.push(style)
  }
  const commands: { id: string; bindings: readonly string[] }[] = []
  for (const { id, uses } of panel.definitions) {
    const command = make(
      "Chrome.PopupCommand",
      id,
      Effect.gen(function* () {
        yield* Binding.link(popup.id, "command", id)
        return yield* Binding.discover(id, "popup", Binding.resolve(uses, "popup"))
      }),
    )
    const bindings = yield* register(
      graph,
      Object.assign(command, { commands: panel.commands }),
      popup.entry,
    )
    commands.push({ id, bindings })
  }
  const bindings = [...new Set(commands.flatMap((command) => command.bindings))].sort()
  return { ...popup, styles, exportName: "default", bindings, commands: commands.sort(byId) }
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
  const popup = panel
    ? yield* popupPlan(
        graph,
        { ...panel, entry: yield* resolveEntry(panel.entry, definition.source) },
        definition.source,
      )
    : undefined
  const menus = [...graph.menus.values()].sort((a, b) => compare(a.name, b.name))
  const commands = [...graph.commands.values()]
    .map((c) => c.route)
    .sort((a, b) => compare(a.name, b.name))
  const invoked = new Set([...commands, ...menus].map((route) => route.action))
  const scripts: ScriptPlan[] = []
  const resolveScript = scriptPlan(graph, invoked, definition.source)
  for (const script of graph.scripts.values()) {
    if (script.actions.size || script.contracts.size) scripts.push(yield* resolveScript(script))
  }
  scripts.sort(byId)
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
    (a, b) =>
      compare(a.from, b.from) ||
      compare(a.operation, b.operation) ||
      compare(a.to, b.to) ||
      compare(a.host ?? "", b.host ?? "") ||
      compare(a.field ?? "", b.field ?? ""),
  )
  const resources = [...graph.nodes].map(([id, { type }]) => ({ id, type })).sort(byId)
  const result = {
    ...(popup && { popup }),
    manifest,
    scripts,
    commands,
    menus,
    resources,
    permissions,
    bindings,
  } satisfies Plan
  const owners = new Map<string, object>()
  for (const edge of bindings) {
    const owner = graph.identities.get(edge.to)
    if (owner) owners.set(edge.to, owner)
  }
  for (const [id, node] of graph.nodes) owners.set(id.slice(graph.namespace.length + 1), node.owner)
  for (const script of graph.scripts.values()) {
    for (const [id, action] of script.actions) owners.set(id, action.declaration)
  }
  declarations.set(result, owners)
  return result
})
