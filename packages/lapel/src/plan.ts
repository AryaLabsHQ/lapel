import { Cause, Effect, Exit } from "effect"
import { Table } from "./action.ts"
import * as Binding from "./binding.ts"
import { isWorkerPermission } from "./capability.ts"
import { Activation } from "./chrome/activation.ts"
import {
  type EntryPlan,
  HostImplementation,
  type PanelRole,
  panelRole,
  StartupImplementation,
} from "./chrome/host.ts"
import type { StartupPlan } from "./browser/prepare.ts"
import { hostsCover } from "./chrome/matches.ts"
import { MountImplementation, PanelImplementation } from "./chrome/panel.ts"
import { ComputeImplementation } from "./compute.ts"
import { planStartup } from "./chrome/preparation.ts"
import { compileTarget, type Manifest, undeclaredTarget } from "./compiler.ts"
import type { Definition, Metadata } from "./extension.ts"
import {
  type CommandProps,
  type ComputeRegistration,
  declarations,
  type NewTabRegistration,
  type PopupRegistration,
  type ScriptActivation,
  type ScriptRegistration,
  type WorkerRegistration,
} from "./registration.ts"
import {
  createRegistry,
  type Declare,
  isolated,
  make,
  type Omission,
  PlanError,
  Registry,
  Resource,
  validId,
} from "./resource.ts"
import { chromeTarget, isTargetName, type Target, type TargetName } from "./target.ts"

export { PlanError } from "./resource.ts"

export interface CommandPlan {
  readonly name: string
  readonly action: string
  readonly file: string
  /** A static action entry executed during the same injection as the content script. */
  readonly invocation?: string
}

export type MenuContext = "page" | "frame" | "selection"

export interface MenuPlan extends CommandPlan {
  readonly title: string
  readonly contexts: readonly [MenuContext, ...MenuContext[]]
  /** Run in the tab's top frame. By default the action runs in the clicked frame. */
  readonly frame?: "top"
}

export interface ActionPlan {
  readonly remote: boolean
  readonly id: string
  readonly exportName: string
  readonly bindings: readonly string[]
}

export interface ActivationPlan extends ScriptActivation {
  /** The full script's own file when the worker injects it. No page can load it. */
  readonly file?: string
}

export interface ScriptPlan {
  readonly shadow?: true
  readonly entries?: readonly EntryPlan[]
  readonly automatic?: NonNullable<ScriptRegistration["automatic"]>
  readonly activation?: ActivationPlan
  readonly id: string
  readonly entry: string
  readonly file: string
  readonly actions: readonly ActionPlan[]
}

/** A dedicated worker that an extension page starts for local computation. */
export interface ComputePlan {
  readonly id: string
  readonly entry: string
  readonly file: string
  readonly actions: readonly string[]
}

export interface Edge {
  readonly host?: Binding.Host
  readonly field?: string
  readonly requiresUserGesture?: true
  readonly from: string
  readonly operation: string
  readonly to: string
}

interface PanelCommandPlan {
  readonly id: string
  readonly bindings: readonly string[]
  readonly role?: PanelRole
}

interface PanelPlan {
  readonly mount?: true
  readonly commands?: readonly PanelCommandPlan[]
  /** What the page's startup script begins. */
  readonly startup?: StartupPlan
  readonly exportName: string
}
export type PopupPlan = Omit<PopupRegistration, "declaration"> & PanelPlan
export type NewTabPlan = Omit<NewTabRegistration, "declaration"> & PanelPlan

export interface Graph {
  readonly id: string
  readonly metadata: Metadata
  readonly targets: readonly TargetGraph[]
}

export interface TargetGraph {
  readonly worker?: Omit<WorkerRegistration, "declaration"> & {
    readonly entries?: readonly EntryPlan[]
  }
  /** Permissions declared without a worker, by resource id. */
  readonly grants?: Readonly<Record<string, Readonly<Record<string, string>>>>
  readonly omissions: readonly Omission[]
  readonly target: Target
  readonly metadata: Metadata
  readonly commandProps: Readonly<Record<string, CommandProps>>
  readonly popup?: PopupPlan
  readonly newTab?: NewTabPlan
  readonly menus: readonly MenuPlan[]
  readonly commands: readonly CommandPlan[]
  readonly scripts: readonly ScriptPlan[]
  readonly compute?: readonly ComputePlan[]
  readonly permissions: Readonly<Record<string, readonly string[]>>
  readonly bindings: readonly Edge[]
  readonly resources: readonly { readonly id: string; readonly type: string }[]
}

export interface Plan extends TargetGraph {
  readonly manifest: Manifest
}

export { declarations } from "./registration.ts"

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
  const validation = createRegistry(graph.namespace, graph.target)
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

function startupProblem(
  implementation: unknown,
  registration: WorkerRegistration | ScriptRegistration,
  entry: string,
) {
  if (
    implementation instanceof StartupImplementation &&
    implementation.owner === registration.declaration &&
    Effect.isEffect(implementation.setup)
  )
    return
  return new PlanError({
    message: `${entry} must default-export ${registration.id}.implement with an Effect from the same declaration`,
    details: {
      code: "file" in registration ? "LAPEL_CONTENT_CONTRACT" : "LAPEL_WORKER_CONTRACT",
      source: entry,
      resource: registration.id,
    },
  })
}

/** Only declaration identities prove lineage. Never infer a caller from its display name. */
export function* planEntries(
  graph: Registry["Service"],
  registration: WorkerRegistration | ScriptRegistration,
  implementation: HostImplementation,
  entry: string,
  handlers: Map<string, object>,
) {
  const { id: hostId, declaration } = registration
  const worker = !("file" in registration)
  const host = worker ? "worker" : "content"
  const invalid = (
    message: string,
    id = hostId,
    code = worker ? "LAPEL_WORKER_CONTRACT" : "LAPEL_CONTENT_CONTRACT",
    capability?: string,
  ) =>
    new PlanError({
      message: `${id}: ${message}`,
      details: { code, source: entry, resource: id, ...(capability && { capability }) },
    })
  if (implementation.owner !== declaration) return yield* invalid("Expected the same declaration")
  if (implementation.issue) return yield* invalid(implementation.issue)
  const result: EntryPlan[] = []
  const start = `${hostId}/start`
  const shared = implementation.definitions.some((d) => d.kind === "start")
  for (const definition of implementation.definitions) {
    const { id, kind, uses, from, source, run } = definition
    const name = id.slice(hostId.length + 1)
    if (!id.startsWith(`${hostId}/`) || !validId(name) || (kind === "start" && id !== start))
      return yield* invalid("Invalid entry name", id)
    if (kind === "action" && worker) {
      if (!Array.isArray(from) || !from.length || new Set(from).size !== from.length)
        return yield* invalid("Declare a nonempty, unique caller list", id, "LAPEL_ACTION_CALLER")
      for (const caller of from) {
        const registered = [
          graph.popups.get(caller?.id),
          graph.newTab,
          isolated(graph.scripts.get(caller?.id)),
        ]
        if (
          !(caller instanceof Resource) ||
          !registered.some((registration) => registration?.declaration === caller)
        )
          return yield* invalid(
            "Expected a registered popup, new tab or isolated automatic content script",
            id,
            "LAPEL_ACTION_CALLER",
          )
      }
    } else if (from !== undefined) return yield* invalid("Only worker actions accept callers", id)
    for (const permission of definition.permissions ?? []) {
      if (
        !worker ||
        !isWorkerPermission(permission) ||
        !Object.hasOwn(registration.permissions, permission)
      )
        return yield* invalid(
          `Declare ${permission} with a reason on ${hostId}`,
          id,
          "LAPEL_WORKER_PERMISSION",
          permission,
        )
      graph.permissions.get(permission)?.add(`${id} → ${source ?? kind}`)
    }
    const suffix = kind.charAt(0).toUpperCase() + kind.slice(1)
    const node = make(
      `Chrome.${worker ? "Worker" : "Content"}${suffix}`,
      id,
      Effect.gen(function* () {
        yield* Binding.link(hostId, kind, id, [], { host })
        if (shared && kind !== "start") yield* Binding.link(id, "use", start, [], { host })
        return yield* Binding.discover(id, host, Binding.resolveUses(uses, host))
      }),
    )
    const bindings = yield* register(graph, node, entry)
    if (kind !== "action" && bindings.includes("Sender"))
      return yield* invalid(
        "Sender is only available to incoming actions",
        id,
        "LAPEL_BINDING_HOST",
      )
    if (kind === "action" && Object.hasOwn(declaration, name)) {
      const reference: unknown = Reflect.get(declaration, name)
      if (reference && typeof reference === "object") handlers.set(id, reference)
    }
    if (run) handlers.set(`Handler/${id}`, run)
    if (definition.authorize) handlers.set(`Authorize/${id}`, definition.authorize)
    result.push({
      id,
      kind,
      bindings,
      ...(source && { source }),
      ...(from && { from: from.map((r) => r.id).sort() }),
      ...panelRole(definition),
    })
  }
  return result.sort(byId)
}

const activationPlan = /* @__PURE__ */ Effect.fn("Lapel.activation")(function* (
  graph: Registry["Service"],
  { id, activation }: ScriptRegistration,
  source?: string,
) {
  if (!activation) return
  const { load } = activation
  const entry = yield* resolveEntry(activation.entry, source)
  const loaded = yield* loadEntry({ id, entry })
  if (!(loaded.default instanceof Activation))
    return yield* new PlanError({
      message: `${entry} must default-export Activation.make from @lapeljs/core/chrome/activation`,
      details: { code: "LAPEL_ACTIVATION", source: entry, resource: id, field: "activation" },
    })
  graph.activations.set(id, loaded.default)
  return { entry, load, ...(load === "worker" && { file: `content/${id}.full.js` }) }
})

/** The worker only injects where the extension already has access. Never widen a grant for it. */
function* checkInjection(graph: Registry["Service"], scripts: readonly ScriptPlan[]) {
  for (const { id, activation, automatic } of scripts) {
    if (activation?.load !== "worker" || !automatic) continue
    const { worker, permissions } = graph
    const invalid = (message: string, field: string) =>
      new PlanError({
        message: `${id} cannot load through a worker: ${message}. Use load "inline" to need no permission.`,
        details: { code: "LAPEL_ACTIVATION", resource: id, field },
      })
    if (!worker) return yield* invalid("include a Chrome.Worker in the extension", "activation")
    const reasons = permissions.get("scripting")
    if (!reasons)
      return yield* invalid(`grant scripting with a reason on ${worker.id}`, "permissions")
    const hosts = Object.keys(worker.hosts)
    const missing = automatic.matches.filter((pattern) => !hostsCover(hosts, pattern))
    if (missing.length)
      return yield* invalid(`hosts on ${worker.id} do not cover ${missing.join(", ")}`, "hosts")
    reasons.add(`${worker.id} → inject → ${id}`)
  }
}

const scriptPlan = (
  graph: Registry["Service"],
  invoked: ReadonlySet<string>,
  handlers: Map<string, object>,
  source?: string,
) =>
  Effect.fn("Lapel.script")(function* (script: ScriptRegistration) {
    const entry = yield* resolveEntry(script.entry, source)
    const loaded = yield* loadEntry({ id: script.id, entry })
    const table = loaded.default
    if (script.automatic) {
      const activation = yield* activationPlan(graph, script, source)
      const planned = {
        id: script.id,
        entry,
        file: script.file,
        automatic: script.automatic,
        ...(activation && { activation }),
        actions: [],
      }
      if (table instanceof HostImplementation) {
        const entries = yield* planEntries(graph, script, table, entry, handlers)
        return { ...planned, entries, ...(table.shadow && { shadow: true as const }) }
      }
      const problem = startupProblem(table, script, entry)
      if (problem) return yield* problem
      return planned
    }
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

const popupPlan = /* @__PURE__ */ Effect.fn("Lapel.popup")(function* <P extends PopupRegistration>(
  graph: Registry["Service"],
  { declaration, ...popup }: P,
  source?: string,
) {
  const host = popup.id === graph.newTab?.id ? "newtab" : "popup"
  const loaded = yield* loadEntry(popup)
  if (!("implement" in declaration)) {
    const exportName = yield* namedExport(loaded, declaration, `Popup ${popup.id}`, popup.entry)
    return { ...popup, exportName }
  }
  const panel = loaded.default
  if (
    !(panel instanceof PanelImplementation || panel instanceof MountImplementation) ||
    panel.owner !== declaration
  ) {
    return yield* new PlanError({
      details: {
        code: host === "newtab" ? "LAPEL_NEW_TAB_CONTRACT" : "LAPEL_POPUP_CONTRACT",
        resource: popup.id,
        source: popup.entry,
      },
      message:
        host === "newtab"
          ? `${popup.entry} must default-export ${popup.id}.implement or ${popup.id}.mount from the same new tab declaration`
          : `${popup.entry} must default-export ${popup.id}.implement or ${popup.id}.mount from the same popup declaration`,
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
  if (panel instanceof MountImplementation) {
    return { ...popup, styles, exportName: "default", mount: true as const }
  }
  const commands: PanelCommandPlan[] = []
  for (const definition of panel.definitions) {
    const { id, uses } = definition
    const command = make(
      host === "newtab" ? "Chrome.NewTabCommand" : "Browser.PopupCommand",
      id,
      Effect.gen(function* () {
        yield* Binding.link(popup.id, "command", id, [], host === "newtab" ? { host } : {})
        return yield* Binding.discover(id, host, Binding.resolve(uses, host))
      }),
    )
    const bindings = yield* register(
      graph,
      Object.assign(command, { commands: panel.commands }),
      popup.entry,
    )
    commands.push({ id, bindings, ...panelRole(definition) })
  }
  const bindings = [...new Set(commands.flatMap((command) => command.bindings))].sort()
  const startup = yield* planStartup(popup.id, panel.prepare, bindings)
  return {
    ...popup,
    styles,
    exportName: "default",
    bindings,
    commands: commands.sort(byId),
    ...(startup && { startup }),
  }
})

const computePlan = /* @__PURE__ */ Effect.fn("Lapel.compute")(function* (
  { id, file, declaration, ...registration }: ComputeRegistration,
  handlers: Map<string, object>,
  source?: string,
) {
  const entry = yield* resolveEntry(registration.entry, source)
  const { default: implementation } = yield* loadEntry({ id, entry })
  const issue = !(implementation instanceof ComputeImplementation)
    ? `Expected a default export from ${id}.implement in ${entry}`
    : implementation.owner !== declaration
      ? "Expected the same compute worker declaration"
      : implementation.issue
  if (issue || !(implementation instanceof ComputeImplementation))
    return yield* new PlanError({
      message: `${id}: ${issue}`,
      details: { code: "LAPEL_COMPUTE_CONTRACT", source: entry, resource: id },
    })
  for (const [action, run] of Object.entries(implementation.handlers)) {
    const reference: unknown = Reflect.get(declaration, action.slice(id.length + 1))
    if (reference && typeof reference === "object") handlers.set(action, reference)
    handlers.set(`Handler/${action}`, run)
  }
  return { id, entry, file, actions: Object.keys(implementation.handlers).sort() }
})

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byId = (a: { id: string }, b: { id: string }) => compare(a.id, b.id)

const resolveTarget = /* @__PURE__ */ Effect.fn("Lapel.resolveTarget")(function* (
  definition: Definition,
  metadata: Metadata,
  target: Target,
): Effect.fn.Return<TargetGraph, PlanError> {
  const graph = createRegistry(definition.id, target)
  yield* register(graph, definition.roots)
  const handlers = new Map<string, object>()
  const [panel] = graph.popups.values()
  const popup = panel
    ? yield* popupPlan(
        graph,
        { ...panel, entry: yield* resolveEntry(panel.entry, definition.source) },
        definition.source,
      )
    : undefined
  const page = graph.newTab
  const newTab = page
    ? yield* popupPlan(
        graph,
        { ...page, entry: yield* resolveEntry(page.entry, definition.source) },
        definition.source,
      )
    : undefined
  const menus = [...graph.menus.values()].sort((a, b) => compare(a.name, b.name))
  const registrations = [...graph.commands.values()].sort((a, b) =>
    compare(a.route.name, b.route.name),
  )
  const commands = registrations.map(({ route }) => route)
  const invoked = new Set([...commands, ...menus].map((route) => route.action))
  const scripts: ScriptPlan[] = []
  const resolveScript = scriptPlan(graph, invoked, handlers, definition.source)
  // A consumer can discover the worker, whose layer may in turn address another script.
  const resolved = new Set<ScriptRegistration>()
  const needsPlan = (script: ScriptRegistration) =>
    !resolved.has(script) && (script.automatic || script.actions.size || script.contracts.size)
  let worker: TargetGraph["worker"]
  do {
    for (const script of graph.scripts.values()) {
      if (!needsPlan(script)) continue
      scripts.push(yield* resolveScript(script))
      resolved.add(script)
    }
    if (!worker && graph.worker) {
      const { id, permissions, hosts } = graph.worker
      const entry = yield* resolveEntry(graph.worker.entry, definition.source)
      const loaded = yield* loadEntry({ id, entry })
      if (loaded.default instanceof HostImplementation) {
        const entries = yield* planEntries(graph, graph.worker, loaded.default, entry, handlers)
        worker = { id, entry, permissions, hosts, entries }
      } else {
        const problem = startupProblem(loaded.default, graph.worker, entry)
        if (problem) return yield* problem
        worker = { id, entry, permissions, hosts }
      }
    }
  } while ([...graph.scripts.values()].some(needsPlan))
  const compute: ComputePlan[] = []
  for (const registration of graph.compute.values())
    compute.push(yield* computePlan(registration, handlers, definition.source))
  for (const { operation, to } of graph.edges.values()) {
    if ((operation === "worker-rpc" || operation === "script-rpc") && !handlers.has(to))
      return yield* new PlanError({
        message: `Missing action implementation: ${to}`,
        details: { code: "LAPEL_ACTION_CONTRACT", resource: to },
      })
  }
  scripts.sort(byId)
  yield* checkInjection(graph, scripts)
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
    ...(worker && { worker }),
    ...(popup && { popup }),
    ...(newTab && { newTab }),
    ...(compute.length && { compute: compute.sort(byId) }),
    ...(graph.grants.size && {
      grants: Object.fromEntries([...graph.grants].sort(([a], [b]) => compare(a, b))),
    }),
    metadata,
    target,
    omissions: graph.omissions,
    commandProps: Object.fromEntries(registrations.map(({ route, props }) => [route.name, props])),
    scripts,
    commands,
    menus,
    resources,
    permissions,
    bindings,
  } satisfies TargetGraph
  const owners = new Map<string, object>()
  for (const edge of bindings) {
    const owner = graph.identities.get(edge.to)
    if (owner) owners.set(edge.to, owner)
  }
  for (const [id, node] of graph.nodes) owners.set(id.slice(graph.namespace.length + 1), node.owner)
  for (const script of graph.scripts.values()) {
    for (const [id, action] of script.actions) owners.set(id, action.declaration)
  }
  for (const [id, handler] of handlers) owners.set(id, handler)
  declarations.set(result, owners)
  return result
})

/** Read and validate the declared targets before loading any target's resources. */
export const declaredTargets = /* @__PURE__ */ Effect.fn("Lapel.declaredTargets")(function* (
  definition: Definition,
) {
  if (!validId(definition.id))
    return yield* new PlanError({ message: `Invalid extension id: ${definition.id}` })
  const { targets = [chromeTarget()], ...metadata } = definition.metadata
  const invalid = (message: string) =>
    new PlanError({
      message,
      details: { code: "LAPEL_TARGET", field: "targets", resource: definition.id },
    })
  if (!Array.isArray(targets) || !targets.length)
    return yield* invalid("Declare at least one browser target")
  const seen = new Set<TargetName>()
  for (const target of targets) {
    if (typeof target !== "object" || !isTargetName(target?.name))
      return yield* invalid("Expected Chrome.Target(), Firefox.Target({ id }) or Safari.Target()")
    if (seen.has(target.name)) return yield* invalid(`Duplicate browser target: ${target.name}`)
    seen.add(target.name)
  }
  return { targets, metadata, seen }
})

const resolveGraph = /* @__PURE__ */ Effect.fn("Lapel.plan")(function* (
  definition: Definition,
  selected?: TargetName,
): Effect.fn.Return<Graph, PlanError> {
  const { targets, metadata, seen } = yield* declaredTargets(definition)
  if (selected !== undefined && !seen.has(selected))
    return yield* undeclaredTarget(definition.id, selected, [...seen])
  const views: TargetGraph[] = []
  for (const target of targets) {
    if (selected === undefined || target.name === selected)
      views.push(yield* resolveTarget(definition, metadata, target))
  }
  return { id: definition.id, metadata, targets: views }
})

/** Resolve each declared target independently, without emitting browser manifests. */
export const planGraph = (definition: Definition) => resolveGraph(definition)

/** Single-target builds never register or load another target's entries. */
export const plan = /* @__PURE__ */ Effect.fn("Lapel.compile")(function* (
  definition: Definition,
  target: TargetName = "chrome",
): Effect.fn.Return<Plan, PlanError> {
  const graph = yield* resolveGraph(definition, target)
  return yield* compileTarget(graph, target)
})
