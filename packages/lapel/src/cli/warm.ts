import { lstatSync } from "node:fs"
import { resolve } from "node:path"
import { isTargetName, type TargetName } from "../target.ts"
import { currentSession, endpoint, exchange, InactiveSession, recovery } from "./dev/channel.ts"
import type { Command } from "./dev/ipc.ts"
import { schemaVersion } from "./version.ts"

type Status = {
  readonly source: string | null
  readonly loaded: string | null
  readonly accepted?: string
  readonly stale: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function success(
  value: unknown,
  target: TargetName = "chrome",
): value is Record<string, unknown> & { ok: true; revision: string } {
  return (
    record(value) &&
    value.ok === true &&
    value.target === target &&
    typeof value.revision === "string" &&
    /^[a-f0-9]{64}$/.test(value.revision)
  )
}

function matches(
  value: unknown,
  id?: string,
  target: TargetName = "chrome",
): value is { ok: true; revision: string } {
  return (
    success(value, target) &&
    Array.isArray(value.tests) &&
    (id === undefined
      ? Array.isArray(value.nodes) &&
        record(value.manifest) &&
        value.manifest.manifest_version === 3
      : value.id === id && Array.isArray(value.uses))
  )
}

// Cache only inside the dev session. A graph belongs to one accepted plan. The first
// lookup of a specific resource still uses the isolated planner for its detailed view.
export function inspectionCache(
  entry: string,
  status: () => Status,
  accepted: () => unknown,
  target: TargetName = "chrome",
) {
  const results = new Map<string | undefined, object>()
  let revision: string | null = null
  let graph: unknown
  return async (id?: string) => {
    const current = status()
    const latest = accepted()
    if (current.stale || revision !== current.source || latest !== graph) {
      results.clear()
      revision = current.accepted ?? current.loaded
      graph = latest
    }
    if (current.stale || (current.accepted ?? current.loaded) !== current.source) return null
    if (id === undefined && matches(graph, undefined, target) && graph.revision === current.source)
      return graph
    const hit = results.get(id)
    if (hit) return hit
    const { projectReport } = await import("./report.ts")
    const data = await projectReport("inspect", entry, id, target)
    const after = status()
    if (
      !matches(data, id, target) ||
      after.stale ||
      data.revision !== current.source ||
      (after.accepted ?? after.loaded) !== data.revision ||
      after.source !== data.revision ||
      latest !== accepted()
    )
      return null
    if (results.size >= 64) results.clear()
    results.set(id, data)
    return data
  }
}

export async function warmGraph(entry: string, id?: string, target: TargetName = "chrome") {
  try {
    const reply = await exchange(entry, { type: "inspect", ...(id && { id }) }, target)
    if ("result" in reply && matches(reply.result, id, target)) return reply.result
  } catch {
    // Inspection is read-only. Fall back to a fresh plan if dev isn't available.
  }
}

type SessionTask = Extract<Command, { type: "check" | "test" }>

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

// Cold and warm runs issue the same receipts. On the fast path the dev process
// validates the catalog and expected case count. Bind the reply to this request
// before forwarding any evidence to the caller.
async function testResult(
  command: Extract<SessionTask, { type: "test" }>,
  value: unknown,
  target: TargetName,
) {
  if (!record(value)) return
  const { id, layer, revision, attempted, passed, failed, failedCases, stale } = value
  if (
    id !== command.id ||
    layer !== command.layer ||
    typeof revision !== "string" ||
    !/^[a-f0-9]{64}$/.test(revision) ||
    typeof stale !== "boolean" ||
    !count(attempted) ||
    !attempted ||
    !count(passed) ||
    !count(failed) ||
    attempted !== passed + failed ||
    !Array.isArray(failedCases) ||
    failedCases.length !== failed ||
    new Set(failedCases).size !== failed ||
    !failedCases.every((n) => count(n) && n >= 1 && n <= attempted)
  )
    return
  // Preserve the fast path for passing cases without importing the test schemas.
  const failures =
    value.failures === undefined
      ? undefined
      : (await import("./failure.ts")).warmFailures(value.failures, command, target, failedCases)
  return {
    id,
    layer,
    revision,
    attempted,
    passed,
    failed,
    failedCases,
    ...(failures && { failures }),
    stale,
    ok: !stale && failed === 0,
  }
}

async function runTask(entry: string, task: SessionTask, target: TargetName) {
  try {
    if (!lstatSync(endpoint(entry, target).root, { throwIfNoEntry: false })) return
  } catch {
    return
  }
  try {
    const reply = await exchange(entry, task, target)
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
    if (task.type === "test") {
      const receipt = await testResult(task, value, target)
      if (receipt) return receipt
    } else if (
      success(value, target) &&
      value.stale === false &&
      value.planOrigin === "dev" &&
      record(value.session) &&
      currentSession(value.session, value.revision) &&
      record(value.checks) &&
      value.checks.plan === "passed" &&
      Array.isArray(value.changed) &&
      record(value.affected) &&
      Array.isArray(value.affected.ids)
    )
      return value
  } catch (cause) {
    if (cause instanceof InactiveSession) {
      if (task.type === "test") return
      return {
        ok: false,
        code: "LAPEL_SESSION_UNAVAILABLE",
        phase: "dev",
        message: `The development session is not available. Run bun lapel check --target ${target} --json for a full report.`,
        next: recovery(entry, "connect", target),
      }
    }
    // A lost reply may hide an executed test or an advanced baseline. Never retry.
  }
  return {
    ok: false,
    code: "LAPEL_SESSION_UNAVAILABLE",
    phase: "dev",
    message:
      task.type === "test"
        ? "The session could not confirm the test result."
        : "The development session did not confirm the incremental check.",
    next:
      task.type === "test"
        ? "Check the development session before running this test again."
        : `Check the dev session and run bun lapel check --target ${target} --json for a full report.`,
  }
}

// Recognize only the documented JSON forms. All other options and diagnostics stay
// with the normal Effect CLI. These paths never start a browser or load project modules.
export async function warmReport(args: readonly string[]) {
  const command = args[0]
  if (
    (command !== "inspect" && command !== "check" && command !== "test") ||
    args.at(-1) !== "--json"
  )
    return
  const query = args.slice(1, -1)
  const targetFlag = query.indexOf("--target")
  const target = targetFlag === -1 ? "chrome" : query[targetFlag + 1]
  if (!isTargetName(target)) return
  if (targetFlag !== -1) query.splice(targetFlag, 2)
  const file = query[0] && !query[0].startsWith("-") ? query.shift() : "extension.ts"
  if (!file) return
  const entry = resolve(file)
  if (command === "test") {
    const [flag, id, layerFlag, layer] = query
    if (
      query.length !== 4 ||
      flag !== "--id" ||
      !id ||
      id.startsWith("-") ||
      layerFlag !== "--layer" ||
      (layer !== "story" && layer !== "scene" && layer !== "play" && layer !== "worker")
    )
      return
    const receipt = await runTask(entry, { type: "test", id, layer }, target)
    return receipt && { ...receipt, target, schemaVersion, command }
  }
  if (command === "check") {
    if (query.length !== 1 || query[0] !== "--changed") return
    const report = await runTask(entry, { type: "check" }, target)
    return report && { ...report, target, schemaVersion, command }
  }
  if (
    query.length &&
    (query.length !== 2 || query[0] !== "--id" || !query[1] || query[1].startsWith("-"))
  )
    return
  const graph = await warmGraph(entry, query[1], target)
  return graph && { ...graph, schemaVersion, command }
}
