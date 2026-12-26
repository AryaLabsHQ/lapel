import { lstatSync } from "node:fs"
import { resolve } from "node:path"
import { endpoint, exchange } from "./dev/channel.ts"
import { schemaVersion } from "./version.ts"

type Status = { readonly source: string; readonly loaded: string | null; readonly stale: boolean }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function success(
  value: unknown,
): value is Record<string, unknown> & { ok: true; revision: string } {
  return (
    record(value) &&
    value.ok === true &&
    typeof value.revision === "string" &&
    /^[a-f0-9]{64}$/.test(value.revision)
  )
}

function matches(value: unknown, id?: string): value is { ok: true; revision: string } {
  return (
    success(value) &&
    Array.isArray(value.tests) &&
    (id === undefined
      ? Array.isArray(value.nodes) &&
        record(value.manifest) &&
        value.manifest.manifest_version === 3
      : value.id === id && Array.isArray(value.uses))
  )
}

// Cache only inside the dev session. A graph belongs to one accepted build. The first
// lookup of a specific resource still uses the isolated planner for its detailed view.
export function inspectionCache(entry: string, status: () => Status, accepted: () => unknown) {
  const results = new Map<string | undefined, object>()
  let revision: string | null = null
  let graph: unknown
  return async (id?: string) => {
    const current = status()
    const latest = accepted()
    if (current.stale || revision !== current.source || latest !== graph) {
      results.clear()
      revision = current.loaded
      graph = latest
    }
    if (current.stale || current.loaded !== current.source) return null
    if (id === undefined && matches(graph) && graph.revision === current.source) return graph
    const hit = results.get(id)
    if (hit) return hit
    const { projectReport } = await import("./report.ts")
    const data = await projectReport("inspect", entry, id)
    const after = status()
    if (
      !matches(data, id) ||
      after.stale ||
      data.revision !== current.source ||
      after.loaded !== data.revision ||
      after.source !== data.revision ||
      latest !== accepted()
    )
      return null
    if (results.size >= 64) results.clear()
    results.set(id, data)
    return data
  }
}

export async function warmGraph(entry: string, id?: string) {
  try {
    const reply = await exchange(entry, { type: "inspect", ...(id && { id }) })
    if ("result" in reply && matches(reply.result, id)) return reply.result
  } catch {
    // Inspection is read-only. Fall back to a fresh plan if dev isn't available.
  }
}

async function warmCheck(entry: string) {
  try {
    if (!lstatSync(endpoint(entry).root, { throwIfNoEntry: false })) return
  } catch {
    return
  }
  try {
    const reply = await exchange(entry, { type: "check" })
    if ("error" in reply) {
      const { DiagnosticFields } = await import("./protocol.ts")
      const Schema = await import("effect/Schema")
      return {
        ok: false,
        ...Schema.decodeUnknownSync(DiagnosticFields, { onExcessProperty: "error" })(reply.error),
      }
    }
    const value = reply.result
    if (value === null) return
    if (
      success(value) &&
      value.stale === false &&
      value.planOrigin === "dev" &&
      record(value.session) &&
      value.session.stale === false &&
      value.session.loaded === value.revision &&
      value.session.source === value.revision &&
      value.session.built === value.revision &&
      record(value.checks) &&
      value.checks.plan === "passed" &&
      Array.isArray(value.changed) &&
      record(value.affected) &&
      Array.isArray(value.affected.ids)
    )
      return value
  } catch {
    // An acknowledged check may advance the baseline. Never silently run it twice.
  }
  return {
    ok: false,
    code: "LAPEL_SESSION_UNAVAILABLE",
    phase: "dev",
    message: "The development session did not confirm the incremental check.",
    next: "Check the dev session and run bun lapel check --json for a full report.",
  }
}

// Recognize only the documented JSON forms. All other options and diagnostics stay
// with the normal Effect CLI. These paths never start Chrome or load project modules.
export async function warmReport(args: readonly string[]) {
  const command = args[0]
  if ((command !== "inspect" && command !== "check") || args.at(-1) !== "--json") return
  const query = args.slice(1, -1)
  const file = query[0] && !query[0].startsWith("-") ? query.shift() : "extension.ts"
  if (!file) return
  const entry = resolve(file)
  if (command === "check") {
    if (query.length !== 1 || query[0] !== "--changed") return
    const report = await warmCheck(entry)
    return report && { ...report, schemaVersion, command }
  }
  if (
    query.length &&
    (query.length !== 2 || query[0] !== "--id" || !query[1] || query[1].startsWith("-"))
  )
    return
  const graph = await warmGraph(entry, query[1])
  return graph && { ...graph, schemaVersion, command }
}
