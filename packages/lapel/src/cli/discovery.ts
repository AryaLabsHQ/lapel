import type { Edge, Plan } from "../plan.ts"
import { testLayers } from "../testing.ts"
import { localPath, sources } from "./discovery/sources.ts"
import { Diagnostic, type TestRef } from "./protocol.ts"

export { api } from "./discovery/api.ts"

// TODO integration: use Edge directly once the authoring milestone lands.
type ResolvedEdge = Edge & { readonly host?: string; readonly field?: string }
function transport(edge: Edge) {
  return edge.operation === "document-rpc" || edge.operation === "invoke" ? "document-rpc" : "local"
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort()

function index(plan: Plan, entry: string) {
  const { root, metadata } = sources(plan, entry)
  const types = new Map(plan.resources.map(({ id, type }) => [id.slice(id.indexOf("/") + 1), type]))
  const outgoing = new Map<string, ResolvedEdge[]>()
  const incoming = new Map<string, ResolvedEdge[]>()
  function add(map: Map<string, ResolvedEdge[]>, key: string, edge: ResolvedEdge) {
    const edges = map.get(key)
    if (edges) edges.push(edge)
    else map.set(key, [edge])
  }
  for (const edge of plan.bindings) {
    add(outgoing, edge.from, edge)
    add(incoming, edge.to, edge)
  }

  const charges = new Map<string, string[]>()
  for (const [permission, reasons] of Object.entries(plan.permissions)) {
    for (const reason of reasons) charges.set(reason, [...(charges.get(reason) ?? []), permission])
  }
  function charged({ from, operation, to }: Edge) {
    return charges.get(`${from} → ${operation} → ${to}`) ?? []
  }
  function hostOf(id: string) {
    switch (types.get(id)) {
      case "Chrome.ContentScript":
      case "Action":
      case "Action.Contract":
        return "content"
      case "Chrome.Popup":
      case "Chrome.PopupCommand":
        return "popup"
      case "Chrome.Command":
      case "Chrome.ContextMenu":
        return "worker"
    }
  }

  function uses(id: string, host?: string, path?: string) {
    return (outgoing.get(id) ?? [])
      .filter((edge) => !host || !edge.host || edge.host === host)
      .filter((edge) => !path || !edge.field || edge.field.startsWith(`${path}.uses.`))
      .map((edge) => {
        const target = hostOf(edge.to) ?? edge.host
        return {
          id: edge.to,
          operation: edge.operation,
          transport: transport(edge),
          ...(target && { host: target }),
          ...(edge.field && { field: edge.field }),
          permissions: charged(edge),
        }
      })
  }

  // A shared binding may be local in one host and use document RPC in another.
  // Traverse each host separately and keep the output a graph, even with shared subtrees.
  function nestedPath(use: ReturnType<typeof uses>[number]) {
    return use.operation === "use" && outgoing.has(use.id) ? use.field : undefined
  }

  function dependencies(id: string, host?: string, path?: string) {
    const result = new Map<string, ReturnType<typeof uses>[number]>()
    const queue = uses(id, host, path)
    for (const use of queue) {
      const path = nestedPath(use)
      const key = `${use.id}@${use.host}@${path}`
      const existing = result.get(key)
      if (existing) {
        existing.permissions = sorted([...existing.permissions, ...use.permissions])
        continue
      }
      result.set(key, use)
      queue.push(...uses(use.id, use.host, path))
    }
    return [...result.values()]
  }

  function node(id: string, host = hostOf(id), path?: string) {
    const parents = (incoming.get(id) ?? []).filter(
      (edge) => !host || hostOf(id) || !edge.host || edge.host === host,
    )
    const hosts = host ? [host] : sorted(parents.flatMap((edge) => (edge.host ? [edge.host] : [])))
    const edges = uses(id, host, path)
    const type = types.get(id) ?? (id.startsWith("Binding/") ? "Binding" : "Capability")
    const direct = type === "Capability" ? parents.flatMap(charged) : []
    return {
      id,
      type,
      ...(hosts.length === 1 ? { host: hosts[0] } : { hosts }),
      ...(path && { via: path }),
      ...metadata(id, type),
      uses: edges,
      consumers: sorted(parents.map(({ from }) => from)),
      permissions: sorted([
        ...direct,
        ...dependencies(id, host, path).flatMap((use) => use.permissions),
      ]),
    }
  }
  const ids = sorted([...types.keys(), ...incoming.keys(), ...outgoing.keys()])
  function callers(id: string) {
    return (incoming.get(id) ?? []).map((edge) => ({
      ...edge,
      host: edge.host ?? hostOf(edge.from),
      transport: transport(edge),
      permissions: charged(edge),
    }))
  }
  return { ids, node, dependencies, callers, root, nestedPath }
}

export function nodes(plan: Plan, entry: string) {
  const { ids, node } = index(plan, entry)
  return ids.map((id) => node(id))
}

export function inspect(plan: Plan, entry: string, tests: readonly TestRef[], id?: string) {
  const { ids, node, dependencies, callers, root, nestedPath } = index(plan, entry)
  if (id === undefined) {
    const popup:
      | (NonNullable<Plan["popup"]> & { readonly styles?: readonly string[] })
      | undefined = plan.popup
    return {
      ...plan,
      scripts: plan.scripts.map((script) => ({ ...script, entry: localPath(root, script.entry) })),
      ...(popup && {
        popup: {
          ...popup,
          entry: localPath(root, popup.entry),
          ...(popup.styles && { styles: popup.styles.map((style) => localPath(root, style)) }),
        },
      }),
      nodes: ids.map((key) => node(key)),
      tests,
    }
  }
  if (!ids.includes(id)) {
    throw new Diagnostic({
      phase: "inspect",
      code: "UnknownResource",
      message: "No planned resource or binding has this id.",
      next: "Run lapel inspect --json and choose a nodes[].id.",
      expected: ids,
    })
  }
  const current = node(id)
  const registered = tests.filter((test) => test.id === id)
  return {
    ...current,
    callers: callers(id),
    uses: current.uses.map((edge) => {
      const child = node(edge.id, edge.host, nestedPath(edge))
      return {
        ...child,
        ...edge,
        uses: sorted(child.uses.map(({ id }) => id)),
        permissions: sorted([...child.permissions, ...edge.permissions]),
      }
    }),
    dependencies: dependencies(id).map((edge) => node(edge.id, edge.host, nestedPath(edge))),
    tests: registered,
    missingLayers: testLayers.filter((layer) => !registered.some((test) => test.layer === layer)),
  }
}
