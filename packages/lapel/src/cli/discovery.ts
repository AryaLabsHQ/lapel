import type { Edge, Plan } from "../plan.ts"
import { testLayers } from "../testing.ts"
import { localPath, sources } from "./discovery/sources.ts"
import { appliesTo, Diagnostic, matchesId, type TestRef, validateResources } from "./protocol.ts"

export { api } from "./discovery/api.ts"

const sorted = (values: Iterable<string>) => [...new Set(values)].sort()

export function resourceIndex(plan: Plan, entry: string) {
  const source = sources(plan, entry)
  const { root, metadata, entries } = source
  function transport(edge: Edge) {
    if (["worker-rpc", "script-rpc", "compute-rpc"].includes(edge.operation)) return edge.operation
    if (edge.operation === "invoke" && plan.target.name === "safari") return "script-injection"
    return edge.operation === "document-rpc" || edge.operation === "invoke"
      ? "document-rpc"
      : "local"
  }
  const types = new Map(plan.resources.map(({ id, type }) => [id.slice(id.indexOf("/") + 1), type]))
  const outgoing = new Map<string, Edge[]>()
  const incoming = new Map<string, Edge[]>()
  function add(map: Map<string, Edge[]>, key: string, edge: Edge) {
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
  function charged({ from, operation, to, requiresUserGesture }: Edge) {
    const permissions = charges.get(`${from} → ${operation} → ${to}`) ?? []
    // A popup and a content script can share the same binding and permission reason.
    return requiresUserGesture
      ? permissions.filter((name) => name !== "clipboardWrite")
      : permissions
  }
  function hostOf(id: string) {
    const entry = entries.get(id)
    if (entry) return entry.host === plan.worker ? "worker" : "content"
    switch (types.get(id)) {
      case "Browser.ContentScript":
      case "Action":
      case "Action.Contract":
        return "content"
      case "Browser.Popup":
      case "Browser.PopupCommand":
        return "popup"
      case "Chrome.NewTab":
      case "Chrome.NewTabCommand":
        return "newtab"
      case "Browser.Command":
      case "Browser.ContextMenu":
      case "Chrome.Worker":
        return "worker"
      case "Browser.ComputeWorker":
      case "Browser.ComputeAction":
        return "compute"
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
          ...(edge.requiresUserGesture && { requiresUserGesture: true }),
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

  // The host declares its entries. That relationship is useful for traversal and
  // impact, but it does not mean the worker calls every action it implements.
  function consumers(id: string) {
    const owner = entries.get(id)?.host.id
    return (incoming.get(id) ?? []).filter((edge) => edge.from !== owner)
  }

  function node(id: string, host = hostOf(id), path?: string) {
    // Actions may be called from a different host. Only shared bindings need host filtering.
    const parents = consumers(id).filter(
      (edge) => !host || hostOf(id) !== undefined || !edge.host || edge.host === host,
    )
    const hosts = host ? [host] : sorted(parents.flatMap((edge) => (edge.host ? [edge.host] : [])))
    const edges = uses(id, host, path)
    const type = types.get(id) ?? (id.startsWith("Binding/") ? "Binding" : "Capability")
    const direct = type === "Capability" ? parents.flatMap(charged) : []
    const event = entries.get(id)?.entry.source
    const worker = plan.worker?.id === id ? plan.worker : undefined
    const reasons = worker?.permissions ?? plan.grants?.[id]
    return {
      id,
      type,
      ...(hosts.length === 1 ? { host: hosts[0] } : { hosts }),
      ...(path && { via: path }),
      ...metadata(id, type),
      ...(reasons && { permissionReasons: reasons }),
      ...(worker && { hostPermissions: worker.hosts }),
      uses: edges,
      consumers: sorted(parents.map(({ from }) => from)),
      permissions: sorted([
        ...direct,
        ...(event ? (charges.get(`${id} → ${event}`) ?? []) : []),
        ...Object.keys(reasons ?? {}),
        ...dependencies(id, host, path).flatMap((use) => use.permissions),
      ]),
    }
  }
  const ids = sorted([...types.keys(), ...incoming.keys(), ...outgoing.keys()])
  function callers(id: string) {
    return consumers(id).map((edge) => ({
      ...edge,
      host: edge.host ?? hostOf(edge.from),
      transport: transport(edge),
      permissions: charged(edge),
    }))
  }
  function resource(id: string, phase: "inspect" | "explain") {
    if (!ids.includes(id))
      throw new Diagnostic({
        phase,
        code: "UnknownResource",
        message: "No planned resource or binding has this id.",
        next: `Run lapel inspect --target ${plan.target.name} --json and choose a nodes[].id.`,
        expected: ids,
      })
    return node(id)
  }
  return { ids, node, resource, dependencies, callers, root, nestedPath, source }
}

export function inspect(plan: Plan, entry: string, catalog: readonly TestRef[], id?: string) {
  const target = plan.target.name
  const tests = catalog.filter((test) => appliesTo(test, target))
  const { ids, node, resource, dependencies, callers, root, nestedPath } = resourceIndex(
    plan,
    entry,
  )
  const installed = tests.filter((test) => test.installation || test.covers)
  const nodes = id === undefined || installed.length ? ids.map((key) => node(key)) : []
  if (installed.length) validateResources(nodes, installed, target)
  if (id === undefined) {
    const { popup, newTab, worker, compute } = plan
    const page = <P extends { readonly entry: string; readonly styles?: readonly string[] }>(
      declared: P,
    ) => ({
      ...declared,
      entry: localPath(root, declared.entry),
      ...(declared.styles && { styles: declared.styles.map((style) => localPath(root, style)) }),
    })
    return {
      ...plan,
      target,
      scripts: plan.scripts.map((script) => ({
        ...script,
        entry: localPath(root, script.entry),
        ...(script.activation && {
          activation: { ...script.activation, entry: localPath(root, script.activation.entry) },
        }),
      })),
      ...(worker && { worker: { ...worker, entry: localPath(root, worker.entry) } }),
      ...(compute && {
        compute: compute.map((item) => ({ ...item, entry: localPath(root, item.entry) })),
      }),
      ...(popup && { popup: page(popup) }),
      ...(newTab && { newTab: page(newTab) }),
      nodes,
      tests,
    }
  }
  const current = resource(id, "inspect")
  const registered = tests.filter((test) => matchesId(test, id))
  return {
    ...current,
    target,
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
    missingLayers: testLayers
      .filter((layer) => layer !== "chrome")
      .filter((layer) => layer !== "worker" || current.type.startsWith("Chrome.Worker"))
      .filter(
        (layer) =>
          !registered.some(
            (test) => test.layer === layer || (layer === "toolbar" && test.layer === "chrome"),
          ),
      ),
  }
}
