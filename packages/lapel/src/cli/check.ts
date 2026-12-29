import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import { isBroadPattern } from "../chrome/matches.ts"
import { targetLabels } from "../target.ts"
import { workdir } from "./cache.ts"
import { currentSession } from "./dev/channel.ts"
import type { Status } from "./dev/ipc.ts"
import { schemaVersion, TargetName, TestRef, validateResources } from "./protocol.ts"
import { digest, snapshot } from "./revision.ts"

const Node = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  definition: Schema.optionalKey(Schema.String),
  implementation: Schema.optionalKey(Schema.String),
  handler: Schema.optionalKey(
    Schema.Struct({ file: Schema.String, name: Schema.String, isolated: Schema.Boolean }),
  ),
  from: Schema.optionalKey(Schema.Array(Schema.String)),
  source: Schema.optionalKey(Schema.String),
  automatic: Schema.optionalKey(
    Schema.Struct({
      matches: Schema.Array(Schema.String),
      runAt: Schema.Literals(["document_start", "document_end", "document_idle"]),
      broadAccess: Schema.optionalKey(Schema.String),
      world: Schema.optionalKey(Schema.Literal("main")),
    }),
  ),
  activation: Schema.optionalKey(
    Schema.Struct({ entry: Schema.String, load: Schema.Literals(["inline", "worker"]) }),
  ),
  role: Schema.optionalKey(Schema.Literals(["automatic", "subscription", "service"])),
  mount: Schema.optionalKey(Schema.Literal(true)),
  hostPermissions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  uses: Schema.Array(Schema.String),
  permissions: Schema.Array(Schema.String),
})

export const Inspection = Schema.Struct({
  ok: Schema.Literal(true),
  target: TargetName,
  revision: Schema.String,
  nodes: Schema.Array(
    Schema.Struct({
      ...Node.fields,
      uses: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          host: Schema.optionalKey(Schema.String),
          transport: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
  permissions: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  tests: Schema.Array(TestRef),
})
export type Inspection = typeof Inspection.Type

export const Baseline = Schema.Struct({
  version: Schema.Literal(schemaVersion),
  target: TargetName,
  revision: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
  importers: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  nodes: Schema.Array(Node),
  permissions: Schema.Array(Schema.String),
  tests: Schema.Array(TestRef),
})

export type Baseline = typeof Baseline.Type
const decode = Schema.decodeUnknownSync(Baseline)

function previous(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null
  try {
    return decode(JSON.parse(readFileSync(path, "utf8")))
  } catch {
    // Discard an unreadable baseline. Report the entire plan, never "no changes".
    return null
  }
}

function unique(items: readonly string[]) {
  return [...new Set(items)].sort()
}

function hostPermissions(graph: Baseline) {
  return graph.nodes.find((node) => node.type === "Chrome.Worker")?.hostPermissions ?? {}
}

/** Commands, queries and subscriptions of an extension page's component. */
export const isPageCommand = (type: string) =>
  type === "Browser.PopupCommand" || type === "Chrome.NewTabCommand"

// Each match pattern that a script has in `graph` and lacks in `other`.
function matchesOnlyIn(graph: Baseline | null, other: Baseline | null) {
  const key = (pattern: string, id: string) => JSON.stringify([pattern, id])
  const shared = new Set(
    other?.nodes.flatMap(
      ({ id, automatic }) => automatic?.matches.map((pattern) => key(pattern, id)) ?? [],
    ),
  )
  const patterns = new Map<string, { id: string; broadAccess?: string }[]>()
  for (const { id, automatic } of graph?.nodes ?? [])
    for (const pattern of automatic?.matches ?? []) {
      if (shared.has(key(pattern, id))) continue
      const reason = isBroadPattern(pattern) ? automatic?.broadAccess : undefined
      const script = { id, ...(reason !== undefined && { broadAccess: reason }) }
      patterns.set(pattern, [...(patterns.get(pattern) ?? []), script])
    }
  return unique([...patterns.keys()]).map((pattern) => ({
    pattern,
    scripts: (patterns.get(pattern) ?? []).sort((a, b) => (a.id < b.id ? -1 : 1)),
  }))
}

// Browser names are unique within a target and owner. The local layers can
// have multiple unnamed cases, so compare their registrations as a group.
function changedRegistrations(before: readonly TestRef[], after: readonly TestRef[]) {
  const registrationKey = ({ id, layer, name }: TestRef) => JSON.stringify([id, layer, name])
  const old = Map.groupBy(before, registrationKey)
  const current = Map.groupBy(after, registrationKey)
  const changed: TestRef[] = []
  for (const key of new Set([...old.keys(), ...current.keys()])) {
    const prior = old.get(key) ?? []
    const next = current.get(key) ?? []
    if (!isDeepStrictEqual(prior, next)) changed.push(...prior, ...next)
  }
  return changed
}

// A registration selects a test. Only a successful case can supply evidence
// of the named input and its outcome on the current build.
export function registeredCommands(tests: readonly TestRef[]) {
  return new Set(
    tests.flatMap((test) => {
      if (test.layer === "chrome" || test.layer === "toolbar") return [test.id]
      return test.layer === "browser" ? (test.covers ?? []) : []
    }),
  )
}

export function impact(
  before: Baseline | null,
  after: Baseline,
  entry: string,
  files: Baseline["files"] = before?.files ?? {},
) {
  const changed = unique([...Object.keys(files), ...Object.keys(after.files)]).filter(
    (path) => files[path] !== after.files[path],
  )
  // Use both graphs. A removed action still affects its former callers and tests.
  const nodes = [...(before?.nodes ?? []), ...after.nodes]
  const tests = [...(before?.tests ?? []), ...after.tests]
  // Stop only the direct import of a single-export handler into its own
  // host. The operation graph tracks its callers. A module with additional
  // exports could also feed unrelated handlers in the same host.
  const graphs = (before ? [before, after] : [after]).map(({ importers, nodes }) => {
    const hosts = new Map<string, Set<string>>()
    for (const { handler, implementation } of nodes) {
      if (!handler?.isolated || !implementation) continue
      const parents = hosts.get(handler.file) ?? new Set<string>()
      parents.add(implementation)
      hosts.set(handler.file, parents)
    }
    return { importers, hosts }
  })
  // A file can declare a binding and also export a helper for unrelated callers.
  // Walk both import graphs before following resource edges, including removed links.
  function importers(files: string[], scope: "resources" | "tests" = "resources") {
    const paths = new Set(files)
    for (const file of paths) {
      for (const graph of graphs) {
        if (!Object.hasOwn(graph.importers, file)) continue
        const hosts = scope === "resources" ? graph.hosts.get(file) : undefined
        for (const parent of graph.importers[file] ?? []) if (!hosts?.has(parent)) paths.add(parent)
      }
    }
    return paths
  }
  const paths = importers(changed)
  const ids = new Set<string>()
  // A private or re-exported declaration has no unique source file. If the edit
  // reaches the extension definition, include those IDs even when the entry
  // also exports named resources. A standalone test importer cannot trigger this.
  if (paths.has(entry)) {
    for (const node of nodes) {
      if (!node.definition && node.type !== "Capability") ids.add(node.id)
    }
  }
  // Editing the catalog itself can change even cases with identical metadata.
  const registrations = changedRegistrations(before?.tests ?? [], after.tests)
  for (const test of changed.includes("lapel.tests.ts") ? tests : registrations) ids.add(test.id)
  const owned = new Set<string>()
  for (const path of paths) {
    const owners = nodes.filter(
      (node) =>
        node.definition === path ||
        node.implementation === path ||
        node.activation?.entry === path ||
        node.handler?.file === path,
    )
    const suites = tests.filter((test) => test.file === path)
    if (owners.length + suites.length) owned.add(path)
    for (const owner of [...owners, ...suites]) ids.add(owner.id)
  }
  // A sibling helper need not have a declaration of its own. Only narrow
  // selection if this particular edit reaches a known resource or registration.
  const unknown =
    !before ||
    (paths.has(entry) && !owned.has(entry)) ||
    changed.some((path) => {
      // Benchmarks select no tests and never enter a build.
      if (path === "lapel.tests.ts" || path === "lapel.benchmarks.ts" || owned.has(path))
        return false
      return !path.startsWith("../") || ![...importers([path])].some((user) => owned.has(user))
    })
  const old = new Map(before?.nodes.map((node) => [node.id, node]))
  const current = new Map(after.nodes.map((node) => [node.id, node]))
  for (const node of nodes) {
    if (unknown || !isDeepStrictEqual(old.get(node.id), current.get(node.id))) ids.add(node.id)
  }
  // Reverse edges transitively, including cycles from a previous tool version.
  const callers = new Map<string, Set<string>>()
  for (const node of nodes) {
    for (const id of node.uses) {
      const parents = callers.get(id) ?? new Set()
      parents.add(node.id)
      callers.set(id, parents)
    }
  }
  for (const id of ids) for (const caller of callers.get(id) ?? []) ids.add(caller)
  // A test registered against one operation can exercise its siblings through
  // a host fixture. Follow imports through the host for tests only, without
  // treating the host, extension entry or other callers as edited.
  if (tests.length && graphs.some(({ hosts }) => hosts.size)) {
    const testPaths = importers(changed, "tests")
    for (const test of tests) if (testPaths.has(test.file)) ids.add(test.id)
  }
  // Rerun an existing action when a shortcut or menu starts targeting it.
  // Do this after traversing callers so unrelated triggers stay out of the result.
  const actions = new Set(
    nodes
      .filter(
        ({ type }) =>
          type === "Action" || type === "Chrome.WorkerAction" || type === "Chrome.ContentAction",
      )
      .map((node) => node.id),
  )
  const native = (node: typeof Node.Type) =>
    node.type === "Browser.Command" || node.type === "Browser.ContextMenu"
  for (const node of nodes) {
    if (!native(node) || !ids.has(node.id)) continue
    for (const id of node.uses) if (actions.has(id)) ids.add(id)
  }

  // A changed declaration affects proof for both its old and new operations.
  // Keep these separate from source edits so callers and local tests stay focused.
  const affectedIds = new Set(ids)
  for (const test of registrations) for (const id of test.covers ?? []) affectedIds.add(id)
  const affected = after.nodes.filter((node) => affectedIds.has(node.id))
  const registered = registeredCommands(after.tests)
  const resources = (graph: Baseline | null) =>
    (graph?.nodes ?? []).filter((node) => node.type !== "Capability" && node.type !== "Binding")
  const added = after.permissions.filter((name) => !before?.permissions.includes(name))
  const removed = before?.permissions.filter((name) => !after.permissions.includes(name)) ?? []
  const priorHosts = before ? hostPermissions(before) : null
  const hosts = hostPermissions(after)
  const unverifiedEntries = affected
    .filter(
      (node) =>
        node.type === "Chrome.Worker" || (node.automatic && node.automatic.world !== "main"),
    )
    .map(({ id }) => id)
    .sort()
  const unobservable = affected
    .filter((node) => node.automatic?.world === "main")
    .map(({ id }) => id)
    .sort()
  // Only verify --strict asks for the commands of a new tab or a Firefox popup.
  const operations = affected.filter(
    (node) =>
      after.target === "chrome" &&
      (node.type === "Browser.PopupCommand" || node.type === "Chrome.ContentCommand"),
  )
  const unverifiedCommands = operations
    .filter((node) => !node.role)
    .map(({ id }) => id)
    .sort()
  const unverifiedAutomatic = affected
    .filter(
      (node) =>
        node.role === "automatic" || (node.role === "subscription" && operations.includes(node)),
    )
    .map(({ id }) => id)
    .sort()
  const unverifiedActions = affected
    .filter((node) => node.type === "Chrome.WorkerAction")
    .map(({ id }) => id)
    .sort()
  // The runner executes a whole (registration ID, layer) group. A covered
  // operation selects the browser group without selecting the owner's local tests.
  const browserGroups = new Set(
    after.tests
      .filter(
        (test) =>
          test.layer === "browser" &&
          (affectedIds.has(test.id) || test.covers?.some((id) => affectedIds.has(id))),
      )
      .map((test) => test.id),
  )
  return {
    baseline: before?.revision ?? null,
    changed,
    resources: {
      added: resources(after)
        .filter(({ id }) => !old.has(id))
        .map(({ id }) => id)
        .sort(),
      removed: resources(before)
        .filter(({ id }) => !current.has(id))
        .map(({ id }) => id)
        .sort(),
    },
    coverage: {
      // Planning cannot establish an observed script, worker or action result.
      ...(unverifiedEntries.length && { unverifiedEntries }),
      ...(unverifiedActions.length && { unverifiedActions }),
      ...(unverifiedCommands.length && { unverifiedCommands }),
      ...(unverifiedAutomatic.length && { unverifiedAutomatic }),
      ...(unobservable.length && {
        unobservable: {
          ids: unobservable,
          reason:
            "Main-world scripts have no trace hooks. Assert the change you expect to see on the page.",
        },
      }),
      // A browser registration drives a popup click. Even a matching id cannot
      // establish delivery by a native command or context menu.
      unverifiedTriggers: affected
        .filter(native)
        .map(({ id }) => id)
        .sort(),
      [`missing${targetLabels[after.target]}`]: affected
        .filter(
          (node) =>
            node.type === "Browser.PopupCommand" &&
            node.role !== "service" &&
            !registered.has(node.id),
        )
        .map(({ id }) => id)
        .sort(),
    },
    affected: {
      ids: [...affectedIds].sort(),
      actions: [...affectedIds].filter((id) => actions.has(id)).sort(),
      tests: after.tests.filter(
        (test) =>
          unknown || ids.has(test.id) || (test.layer === "browser" && browserGroups.has(test.id)),
      ),
      permissions: unique([
        ...added,
        ...removed,
        ...nodes.filter((node) => affectedIds.has(node.id)).flatMap((node) => node.permissions),
      ]),
    },
    permissions: { added, removed },
    contentMatches: {
      added: matchesOnlyIn(after, before),
      removed: matchesOnlyIn(before, after),
    },
    hostPermissions: {
      added: Object.keys(hosts)
        .filter((host) => !priorHosts || !Object.hasOwn(priorHosts, host))
        .sort(),
      removed: Object.keys(priorHosts ?? {})
        .filter((host) => !Object.hasOwn(hosts, host))
        .sort(),
      reasons: { before: priorHosts, after: hosts },
    },
  }
}

interface CheckOptions {
  readonly entry: string
  readonly incremental: boolean
  readonly source: ReturnType<typeof snapshot>
  readonly inspection: Inspection
  readonly session: typeof Status.Type | null
  readonly origin: "dev" | "fresh"
}

export function fastCheck(
  entry: string,
  outdir: string,
  inspection: Inspection | null,
  session: typeof Status.Type,
) {
  if (!inspection || !currentSession(session, inspection.revision)) return null
  const ids = new Set(inspection.nodes.map((node) => node.id))
  if (inspection.tests.some((test) => !ids.has(test.id) || test.covers?.some((id) => !ids.has(id))))
    return null
  const source = snapshot(entry, outdir)
  if (source.revision !== inspection.revision) return null
  return check({ entry, incremental: true, source, inspection, session, origin: "dev" })
}

export function projectBaseline(
  source: ReturnType<typeof snapshot>,
  inspection: Inspection,
): Baseline {
  const { target, nodes: graph, tests } = inspection
  return {
    version: schemaVersion,
    target,
    ...source,
    nodes: graph.map((node) => ({
      id: node.id,
      type: node.type,
      ...(node.definition && { definition: node.definition }),
      ...(node.implementation && { implementation: node.implementation }),
      ...(node.handler && { handler: node.handler }),
      ...(node.from && { from: node.from }),
      ...(node.source && { source: node.source }),
      ...(node.automatic && { automatic: node.automatic }),
      ...(node.activation && { activation: node.activation }),
      ...(node.role && { role: node.role }),
      ...(node.mount && { mount: node.mount }),
      ...(node.hostPermissions && { hostPermissions: node.hostPermissions }),
      uses: unique(node.uses.map(({ id }) => id)),
      permissions: unique(node.permissions),
    })),
    permissions: Object.keys(inspection.permissions).sort(),
    tests,
  }
}

export function check({ entry, incremental, source, inspection, session, origin }: CheckOptions) {
  const { target, nodes: graph, tests } = inspection
  validateResources(graph, tests, target)
  const stale = session !== null && !currentSession(session, source.revision)
  const path = join(workdir(entry, target), `check-${digest(basename(entry))}.json`)
  const cached = incremental ? previous(path) : null
  const before = cached?.target === target ? cached : null
  const after = projectBaseline(source, inspection)
  const changes = impact(before, after, basename(entry))
  if (!stale && (!before || !isDeepStrictEqual(before, after))) {
    const stage = `${path}.${crypto.randomUUID()}`
    writeFileSync(stage, JSON.stringify(after), { flag: "wx", mode: 0o600 })
    renameSync(stage, path)
  }
  return {
    ok: !stale,
    target,
    revision: source.revision,
    session,
    stale,
    planOrigin: origin,
    checks: { plan: "passed", typecheck: "not-run", tests: "not-run" },
    ...changes,
    ...(stale && {
      code: "LAPEL_STALE",
      phase: "dev",
      message: "The browser has not accepted this source revision.",
      next: "Check the development stream and retry after a successful reload.",
    }),
  }
}
