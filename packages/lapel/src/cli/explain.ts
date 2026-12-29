import { panelDefinition } from "../chrome/panel.ts"
import type { Plan } from "../plan.ts"
import { isPageCommand } from "./check.ts"
import { resourceIndex } from "./discovery.ts"
import { storageOperation } from "./discovery/sources.ts"
import { explainSources, safeFile } from "./explain-source.ts"
import { appliesTo, matchesId, type TestRef, validateResources } from "./protocol.ts"

/** Actions whose entry lists handlers directly, not under `actions`. */
const tables = ["Action", "Browser.ComputeAction"]

const unique = (values: Iterable<string>) => [...new Set(values)].sort()

function affectedTests(tests: readonly TestRef[], ids: ReadonlySet<string>) {
  // A covered scenario retains its owner's one-based verification ordinal,
  // even when some earlier scenarios don't cover this command.
  const counts = new Map<string, number>()
  return tests.flatMap((test) => {
    const { id, layer, name } = test
    const group = `${id}:${layer}`
    const ordinal = (counts.get(group) ?? 0) + 1
    counts.set(group, ordinal)
    const matches = [...ids].filter((key) => matchesId(test, key))
    if (!matches.length) return []
    return [{ id, layer, file: safeFile(test.file), case: ordinal, ...(name && { name }), matches }]
  })
}

export function explain(plan: Plan, entry: string, catalog: readonly TestRef[], id: string) {
  const target = plan.target.name
  const { ids, node, resource, dependencies, nestedPath, source } = resourceIndex(plan, entry)
  const current = resource(id, "explain")
  const tests = catalog.filter((test) => appliesTo(test, target))
  validateResources(
    ids.map((key) => node(key)),
    tests,
    target,
  )
  const lookup = explainSources(source)
  const unknowns: string[] = []
  function pageCommand(key: string) {
    const owner = source.owners?.get(key)
    if (!owner || !("commands" in owner) || !owner.commands || typeof owner.commands !== "object")
      return
    const spec = panelDefinition(owner.commands, key)
    if (!spec) return
    const name = key.slice(key.lastIndexOf("/") + 1)
    return {
      ...lookup.panel(owner.commands, name, current.implementation, spec),
      commandHandler: lookup.exported(spec.run),
      invalidates: spec.invalidates ?? [],
      query: !!spec.query,
    }
  }
  const panel = isPageCommand(current.type) ? pageCommand(id) : undefined
  if (isPageCommand(current.type) && !panel) unknowns.push(`${id} command metadata`)
  if (panel && !panel.query && current.role !== "service" && !panel.handlers.length)
    unknowns.push(`${id} ${current.role === "subscription" ? "subscription" : "UI dispatch"} site`)
  const invalidates = panel?.invalidates ?? []
  const roots = [current, ...invalidates.map((query) => node(query))]
  const seen = new Set<string>()
  const reached = roots
    .flatMap((root) => [
      root,
      ...dependencies(root.id).map((edge) => node(edge.id, edge.host, nestedPath(edge))),
    ])
    .filter((item) => {
      const key = JSON.stringify([item.id, "host" in item ? item.host : item.hosts, item.via])
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  const bindings = reached.flatMap((item) =>
    item.uses.map(({ id, operation, transport, permissions }) => ({
      from: item.id,
      to: id,
      operation,
      transport,
      permissions,
    })),
  )
  const actions = reached
    .filter(
      (item) =>
        item.type === "Chrome.WorkerAction" ||
        item.type === "Action" ||
        item.type === "Browser.ComputeAction" ||
        item.type === "Chrome.ContentAction",
    )
    .map((item) => {
      const trace = lookup.actionSource(item.id, item.implementation, tables.includes(item.type))
      if (!trace.binding) unknowns.push(`${item.id} binding site`)
      if (!trace.handler) unknowns.push(`${item.id} handler implementation`)
      return {
        id: item.id,
        definition: safeFile(item.definition),
        entry: safeFile(item.implementation),
        from: item.from ?? [],
        hasAuthorizationPolicy: !!source.owners?.has(`Authorize/${item.id}`),
        ...trace,
      }
    })
  const persistence = reached.flatMap((item) => {
    if (!storageOperation.test(item.id)) return []
    const definition = safeFile(item.definition)
    if (!definition) unknowns.push(`${item.id} storage declaration`)
    return [
      {
        id: item.id,
        definition,
        via: unique(bindings.filter((binding) => binding.to === item.id).map(({ from }) => from)),
      },
    ]
  })
  const file = safeFile(current.definition)
  const definition =
    panel?.definition ?? lookup.exported(source.owners?.get(id)) ?? (file ? { file } : undefined)
  if (!definition && current.type !== "Capability") unknowns.push(`${id} declaration`)
  const related = new Set(reached.map((item) => item.id))
  // An implementation edit can affect callers, but a caller's unrelated
  // sibling commands are not dependencies of the selected command.
  const consumers = new Set([id])
  for (const key of consumers) {
    for (const caller of node(key).consumers) {
      if (caller === plan.popup?.id || caller === plan.newTab?.id) continue
      consumers.add(caller)
      related.add(caller)
    }
  }
  const worker =
    plan.worker &&
    reached.some((item) => item.id === plan.worker?.id || item.owner === plan.worker?.id)
      ? plan.worker
      : undefined
  return {
    target,
    id,
    type: current.type,
    definition,
    entry: safeFile(current.implementation),
    commandHandler: panel?.commandHandler,
    uiHandlers: panel?.handlers ?? [],
    ...(current.role === "automatic" && { automatic: true as const }),
    ...(current.role === "subscription" && { subscription: true as const }),
    ...(current.role === "service" && { service: true as const }),
    invalidates,
    bindings,
    actions,
    permissions: unique(roots.flatMap((root) => root.permissions)),
    ...(worker && {
      worker: {
        id: worker.id,
        permissions: Object.keys(worker.permissions).sort(),
        hostPermissionCount: Object.keys(worker.hosts).length,
      },
    }),
    persistence,
    tests: affectedTests(tests, related),
    unknowns,
  }
}
