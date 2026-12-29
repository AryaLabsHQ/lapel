import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import type { TargetName } from "../target.ts"
import { gitBaseline, workspacePaths } from "./baseline.ts"
import { workdir } from "./cache.ts"
import {
  Baseline,
  Inspection as Graph,
  impact,
  projectBaseline,
  registeredCommands,
} from "./check.ts"
import { Diagnostic } from "./protocol.ts"
import { type Catalog, validatedCatalog } from "./report.ts"
import { digest, snapshot } from "./revision.ts"

export { resolveBase } from "./baseline.ts"

export type Inspection = typeof Catalog.Type

export async function loadInspection(entry: string, target: TargetName) {
  const inspection = await validatedCatalog(entry, { target, dev: false })
  if (inspection.target !== target)
    throw new Diagnostic({
      code: "VerifyTarget",
      phase: "plan",
      message: "The inspected target does not match the requested target.",
      next: "Inspect the extension with the same --target.",
    })
  return inspection
}

// This is graph metadata only. A snapshot never supplies passing test evidence,
// and neither a dev session nor a successful check can advance this baseline.
const GraphSnapshot = Schema.Struct({
  ...Baseline.fields,
  entry: Schema.String,
  reasons: Graph.fields.permissions,
})
type GraphSnapshot = typeof GraphSnapshot.Type

function currentGraph(entry: string, target: TargetName, inspection: Inspection): GraphSnapshot {
  const source = snapshot(entry)
  if (source.revision !== inspection.revision) {
    throw new Diagnostic({
      code: "VerifyStale",
      phase: "plan",
      message: "Sources changed during verification planning.",
      next: "Rerun verify after saving the project.",
    })
  }
  return {
    ...projectBaseline(source, inspection),
    entry: basename(entry),
    target,
    reasons: inspection.permissions,
  }
}

function filename(entry: string, target: TargetName, revision: string) {
  return `verify-${digest(JSON.stringify([basename(entry), target, revision]))}.json`
}

export function saveBaseline(entry: string, target: TargetName, inspection: Inspection) {
  const graph = currentGraph(entry, target, inspection)
  const path = join(workdir(entry, target), filename(entry, target, graph.revision))
  try {
    writeFileSync(path, JSON.stringify(graph), { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
  }
}

type GitBase = ReturnType<typeof gitBaseline>

function matchingGraph(entry: string, target: TargetName, base: GitBase) {
  const directory = join(dirname(entry), ".lapel", target === "chrome" ? "" : target)
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return null
  const path = join(directory, filename(entry, target, base.revision))
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null
  try {
    const graph = Schema.decodeUnknownSync(GraphSnapshot)(JSON.parse(readFileSync(path, "utf8")))
    if (
      graph.target !== target ||
      graph.entry !== basename(entry) ||
      graph.revision !== base.revision ||
      !isDeepStrictEqual(graph.files, base.files)
    )
      return null
    return graph
  } catch {
    // The Git inventory is still authoritative when no local graph is available.
    return null
  }
}

function coverage(
  after: GraphSnapshot,
  before: GraphSnapshot | null,
  changes: ReturnType<typeof impact>,
  changed: boolean,
) {
  const ids = new Set(changes.affected.ids)
  const commands = after.nodes.filter((node) => node.type === "Browser.PopupCommand")
  const registered = registeredCommands(after.tests)
  const directPopupCommands: string[] = []
  const missingBrowser: string[] = []
  const unverifiedTriggers: string[] = []
  for (const node of after.nodes) {
    if (!ids.has(node.id)) continue
    const tests = after.tests.filter((test) => test.id === node.id)
    const uses = (service: string) =>
      tests.some((test) => test.layer === "browser" && test.uses?.includes(service))
    if (
      (node.type === "Browser.Command" && !uses("keyboard")) ||
      (node.type === "Browser.ContextMenu" && !uses("menu"))
    )
      unverifiedTriggers.push(node.id)
    if (node.type !== "Browser.PopupCommand" || node.role === "service") continue
    if (!registered.has(node.id)) missingBrowser.push(node.id)
    const prior = before?.nodes.find((old) => old.id === node.id)
    // An edit to a shared panel file alone cannot identify the edited button.
    const direct = [node.definition, node.implementation].some(
      (file) =>
        file &&
        changes.changed.includes(file) &&
        commands.filter((command) => command.definition === file || command.implementation === file)
          .length === 1,
    )
    if (changed && (direct || (before && !isDeepStrictEqual(prior, node))))
      directPopupCommands.push(node.id)
  }
  const { unverifiedEntries, unverifiedActions, unverifiedCommands, unverifiedAutomatic } =
    changes.coverage
  return {
    unverifiedTriggers,
    missingBrowser,
    directPopupCommands,
    ...(unverifiedEntries && { unverifiedEntries }),
    ...(unverifiedActions && { unverifiedActions }),
    ...(unverifiedCommands && { unverifiedCommands }),
    ...(unverifiedAutomatic && { unverifiedAutomatic }),
  }
}

export function selectChanges(
  entry: string,
  target: TargetName,
  inspection: Inspection,
  baseline: GitBase | string | null,
) {
  const after = currentGraph(entry, target, inspection)
  if (baseline && typeof baseline !== "string") workspacePaths(entry, after.files)
  const base = typeof baseline === "string" ? gitBaseline(entry, baseline, after) : baseline
  return planForGraph(entry, after, base)
}

function planForGraph(entry: string, after: GraphSnapshot, base: GitBase | null) {
  const { target } = after
  const before = !base
    ? null
    : base.revision === after.revision
      ? after
      : matchingGraph(entry, target, base)
  // Git can establish the exact file delta even when the previous graph is
  // unknown. In that case select the entire current graph. Today's owners
  // cannot identify a removed registration or a newly wired trigger.
  const changes = impact(before, after, basename(entry), base?.files)
  // A registration may target a page, such as a popup, or one of its commands,
  // or open it from another resource's scenario. Include those browser
  // registrations without widening lower-layer tests.
  const ids = new Set(changes.affected.ids)
  for (const [type, service, layers] of [
    ["Browser.Popup", "popup", ["browser", "chrome", "toolbar"]],
    ["Chrome.NewTab", "newTab", ["browser"]],
  ] as const) {
    const page = after.nodes.find((node) => node.type === type && ids.has(node.id))
    if (!page) continue
    const selected = new Set(changes.affected.tests)
    const registrations: readonly string[] = layers
    changes.affected.tests = after.tests.filter(
      (test) =>
        selected.has(test) ||
        (registrations.includes(test.layer) &&
          (test.id === page.id || page.uses.includes(test.id) || !!test.uses?.includes(service))),
    )
  }
  return {
    revision: after.revision,
    target,
    base: base && {
      ref: base.ref,
      commit: base.commit,
      revision: base.revision,
      graph: before ? "known" : "unknown",
    },
    changed: changes.changed,
    affected: changes.affected,
    coverage: coverage(after, before, changes, base !== null),
    resources: before ? changes.resources : null,
    hostPermissions: {
      added: before ? changes.hostPermissions.added : null,
      removed: before ? changes.hostPermissions.removed : null,
      reasons: changes.hostPermissions.reasons,
    },
    permissions: {
      added: before ? changes.permissions.added : null,
      removed: before ? changes.permissions.removed : null,
      reasons: { before: before?.reasons ?? null, after: after.reasons },
    },
  }
}

type Changes = ReturnType<typeof selectChanges>
export type VerificationPlan = Omit<Changes, "coverage"> & {
  readonly coverage: Changes["coverage"] & {
    /** Pages verify --strict asks to survive an immediate departure. */
    readonly unverifiedPersistence?: readonly string[]
    /** Pages verify --strict asks to have a storage write refused. */
    readonly unverifiedRefusal?: readonly string[]
  }
}

export function changePlan(
  entry: string,
  base: string,
  target: TargetName,
  inspection: Inspection,
) {
  return selectChanges(entry, target, inspection, base)
}

export function cleanPlan(entry: string, target: TargetName, inspection: Inspection) {
  return selectChanges(entry, target, inspection, null)
}

// Keep the Git delta for inspection even when narrowing would be unsafe. In
// particular, a full suite must still enforce a directly edited popup command.
export function smartPlan(
  entry: string,
  base: string,
  target: TargetName,
  inspection: Inspection,
  externalInputs: boolean,
) {
  const after = currentGraph(entry, target, inspection)
  let baseline: GitBase
  try {
    baseline = gitBaseline(entry, base, after)
  } catch (error) {
    if (!(error instanceof Diagnostic)) throw error
    const { code } = error.fields
    if (code !== "VerifyBase" && code !== "VerifyBasePath") throw error
    return {
      plan: planForGraph(entry, after, null),
      reason: code === "VerifyBase" ? "unavailable-base" : "unsupported-path",
    }
  }

  const plan = planForGraph(entry, after, baseline)
  if (plan.base?.graph === "unknown") return { plan, reason: "unknown-graph" }
  const reason = fullSuiteReason(plan, inspection, externalInputs)
  if (!reason) return { plan, reason: "affected" }
  const full = planForGraph(entry, after, null)
  return {
    reason,
    plan: {
      ...plan,
      affected: full.affected,
      coverage: { ...full.coverage, directPopupCommands: plan.coverage.directPopupCommands },
    },
  }
}

function fullSuiteReason(plan: VerificationPlan, inspection: Inspection, externalInputs: boolean) {
  if (externalInputs) return "external-inputs"
  if (!plan.changed.length) return "unchanged"
  if (!plan.affected.tests.length) return "no-affected-tests"
  if (
    plan.permissions.added?.length ||
    plan.permissions.removed?.length ||
    plan.hostPermissions.added?.length ||
    plan.hostPermissions.removed?.length
  )
    return "permissions"
  if (plan.changed.some((path) => path.endsWith(".css"))) return "styles"
  const affected = new Set(plan.affected.ids)
  // A storage migration can also affect upgrade cases owned by other resources.
  if (
    inspection.nodes.some(
      (node) => node.type.startsWith("Browser.Storage") && affected.has(node.id),
    )
  )
    return "storage"
  // Scripts can affect pages in other scenarios without an import or covers
  // edge. Removing one can change those pages just as much as adding one.
  if (
    plan.resources?.removed.length ||
    inspection.nodes.some((node) => node.automatic && affected.has(node.id))
  )
    return "shared-resources"
  if (plan.affected.tests.length === inspection.tests.length) return "all-tests-affected"
}
