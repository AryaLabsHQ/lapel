import { basename } from "node:path"
import { validId } from "../resource.ts"
import type { TargetName } from "../target.ts"
import { needsNative, usesSharedProfile } from "./browser-driver.ts"
import type { Inspection, VerificationPlan } from "./change-select.ts"
import { commandKind, guidance, lifecycleGuidance, obstacle } from "./command-proof.ts"
import type { Focus } from "./focused.ts"
import type { OfflineOptions } from "./offline.ts"
import type { assess, GradedReceipt, Requirement, Status } from "./proof.ts"
import { type Diagnostic, matchesId, type TestRef } from "./protocol.ts"
import { digest } from "./revision.ts"
import type { TestReceipt } from "./tests.ts"

export interface VerificationRequest {
  readonly smart?: boolean
  readonly base: string | undefined
  readonly plan: boolean
  readonly runner?: string | OfflineOptions
  readonly focus?: Focus
  /** Run what this machine can and list the rest. */
  readonly local?: boolean
  /** Fail on every gap instead of only listing it. */
  readonly strict?: boolean
}

export function selectionInfo(options: VerificationRequest, commit?: string) {
  const { smart, base, focus } = options
  const ref = base ?? (smart ? "HEAD" : null)
  return {
    mode: focus?.kind ?? (smart ? "smart" : ref ? "changed" : "clean"),
    base: ref && /^[\w][\w./-]*(?:[~^]\d*)*$/.test(ref) ? ref : null,
    commit: commit ?? null,
  }
}

// Run from the extension directory. A private fixture or executable path
// must never enter the report, and an unset input must stop the shell.
export function rerun(
  entry: string,
  target: TargetName | "all",
  options: VerificationRequest,
  commit?: string,
) {
  const { focus, runner, smart, base, plan, local, strict } = options
  const args = ["bun lapel", focus ? "test" : "verify"]
  const variable = (name: string) => `"\${LAPEL_${name}:?}"`
  const file = basename(entry)
  if (file !== "extension.ts")
    args.push(/^[\w][\w.-]*\.[cm]?[jt]sx?$/.test(file) ? file : variable("ENTRY"))
  args.push(target === "all" ? "--all" : `--target ${target}`)
  if (focus?.kind === "resource")
    args.push(
      "--id",
      focus.id.split("/").every(validId) ? focus.id : variable("ID"),
      "--layer browser",
    )
  else if (focus?.kind === "visual") {
    args.push("--visual")
    if (focus.changed) args.push("--changed")
  } else {
    args.push(smart ? "--smart" : base ? "--changed" : "--clean")
    if (base || commit)
      args.push(
        "--base",
        commit ?? (/^[\w][\w./-]*$/.test(base ?? "") ? base : undefined) ?? variable("BASE"),
      )
    if (plan) args.push("--plan")
    if (strict) args.push("--strict")
  }
  if (local) args.push("--local")
  if (typeof runner === "string") args.push("--runner", variable("RUNNER"))
  else if (runner) {
    args.push("--offline")
    if (runner.previousZip) args.push("--previous-zip", variable("PREVIOUS_ZIP"))
    if (runner.baselines) args.push("--baselines", variable("BASELINES"))
    if (runner.artifacts) args.push("--artifacts", variable("ARTIFACTS"))
    if (runner.captureFailures) args.push("--capture-failures")
  }
  return [...args, "--json"].join(" ")
}

// Identity excludes revision, job, line numbers, measured values and prose.
function failureId(...identity: readonly unknown[]) {
  return `verify-${digest(JSON.stringify(identity)).slice(0, 24)}`
}

export function diagnosticReport(
  target: TargetName | "all",
  diagnostics: readonly Diagnostic["fields"][],
  command: string,
) {
  return diagnostics.map((item) => {
    const { code, phase, resource, field, source } = item
    if (code === "VerifySafariFrameMenu" || /^Verify(?:Unverified|Lifecycle)/.test(code))
      return item
    return {
      ...item,
      failureId: failureId(target, code, phase, resource, field, source),
      rerun: command,
    }
  })
}

type Receipt = TestReceipt & { readonly status: Status }

export function receiptReport<T extends Receipt>(target: TargetName, receipt: T, stale: boolean) {
  const { failures, scenarios, id, layer } = receipt
  return {
    ...receipt,
    ...(stale && { status: "stale" as const, stale: true }),
    ...(failures && {
      failures: failures.map((failure) => ({
        ...failure,
        failureId: failureId(
          target,
          id,
          layer,
          scenarios?.[failure.case - 1]?.name ?? failure.case,
        ),
      })),
    }),
  }
}

export function evidenceSummary(
  plan: VerificationPlan | null,
  receipts: readonly Receipt[],
  packageChecked: boolean,
) {
  const summary = { installed: false, artifactMatched: false, passed: 0, failed: 0, blocked: 0 }
  if (!packageChecked || !plan) return summary
  const tests = plan.affected.tests
  // An installed-only Chrome session starts an empty profile to read its
  // version. Only the case's own isolated profile can prove installation.
  summary.installed =
    usesSharedProfile(tests) ||
    receipts.some(
      (receipt) =>
        receipt.layer === "browser" &&
        receipt.scenarios?.some((scenario) => scenario.status === "passed"),
    )
  summary.artifactMatched = true
  for (const receipt of receipts) {
    const blocked = receipt.scenarios?.filter((item) => item.status === "blocked").length ?? 0
    summary.passed += receipt.passed
    summary.failed += receipt.failed - blocked
    summary.blocked +=
      receipt.status === "blocked" && !receipt.attempted
        ? tests.filter((test) => test.id === receipt.id && test.layer === receipt.layer).length
        : blocked
  }
  return summary
}

interface Gap {
  readonly id: string
  readonly reason: string
  readonly required?: string
  readonly scenario?: string
}

/** Say how to close a gap, and how to run only the group that would. */
export function explainGaps(
  gaps: readonly Gap[],
  {
    entry,
    target,
    options,
    plan,
    nodes = [],
    ran = [],
    receipts = [],
  }: {
    readonly entry: string
    readonly target: TargetName
    readonly options: VerificationRequest
    readonly plan: VerificationPlan | null
    /** Left out after the sources changed, when advice about them could be wrong. */
    readonly nodes?: Inspection["nodes"]
    /** The selected tests that ran, and what they returned. */
    readonly ran?: readonly TestRef[]
    readonly receipts?: readonly GradedReceipt[]
  },
) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const tests = plan?.affected.tests.filter((test) => test.layer === "browser") ?? []
  const { runner } = options
  return gaps.map((gap) => {
    const { id, required } = gap
    const node = byId.get(id)
    // Requirements and stale runs already say what happened to their cases.
    const found = gap.reason.startsWith("Verify")
      ? obstacle(gap, node, tests, ran, receipts)
      : undefined
    const reason = found && found.reason !== "uncredited" ? found.reason : gap.reason
    const owner = found?.group ?? tests.find((test) => matchesId(test, id))?.id
    const [host = id] = id.split("/")
    const group = owner ?? (commandKind(node) ? host : id)
    const installed =
      node?.type === "Chrome.ContentCommand" ||
      node?.type === "Chrome.Worker" ||
      node?.type === "Chrome.WorkerAction" ||
      node?.type === "Browser.ContentScript"
    const isolated =
      target === "chrome" &&
      (installed ||
        typeof runner === "object" ||
        tests.some((test) => test.id === group && (test.installation || needsNative(test))))
    // Only verify runs Firefox in a container or hands a job to a runner.
    const command =
      typeof runner === "string" || (runner && target !== "chrome")
        ? rerun(entry, target, options, plan?.base?.commit)
        : rerun(entry, target, {
            base: undefined,
            plan: false,
            focus: { kind: "resource", id: group },
            ...(isolated && { runner: {} }),
          })
    const next =
      reason === "stale" || !nodes.length
        ? "Repeat this group on a stable revision."
        : reason === "failed"
          ? "Fix the failing case in receipts[].failures, then run this group again."
          : reason === "blocked" || reason === "skipped"
            ? "Run this group where its browser and input are available."
            : found?.next
              ? found.next
              : required === "lifecycle.persistence" || required === "lifecycle.refusal"
                ? lifecycleGuidance(required, node, target)
                : guidance(id, node, target)
    return {
      ...gap,
      reason,
      ...(found?.scenario && { scenario: found.scenario }),
      next,
      rerun: command,
    }
  })
}

export function unverified(
  plan: VerificationPlan | null,
  required: readonly Requirement[],
  evidence: ReturnType<typeof assess>["evidence"],
  diagnostics: readonly Diagnostic["fields"][],
  stale: boolean,
) {
  const gaps: Gap[] = []
  for (const [index, requirement] of required.entries()) {
    const item = evidence[index]
    if (!stale && item?.status === "passed") continue
    const reason = stale
      ? "stale"
      : !item
        ? "not-run"
        : item.status === "incomplete"
          ? item.reason
          : item.status
    gaps.push({
      id: requirement.id,
      required: requirement.required,
      reason,
      ...(requirement.installedScenario && { scenario: requirement.installedScenario }),
    })
  }
  const coverage = plan?.coverage
  if (!coverage) return gaps
  for (const id of coverage.missingBrowser) gaps.push({ id, reason: "missing-registration" })
  for (const [key, code, required] of [
    ["unverifiedEntries", "VerifyUnverifiedEntries"],
    ["unverifiedActions", "VerifyUnverifiedActions"],
    ["unverifiedCommands", "VerifyUnverifiedCommands"],
    ["unverifiedAutomatic", "VerifyUnverifiedAutomatic"],
    ["unverifiedPersistence", "VerifyLifecyclePersistence", "lifecycle.persistence"],
    ["unverifiedRefusal", "VerifyLifecycleRefusal", "lifecycle.refusal"],
  ] as const) {
    const issue = diagnostics.find((item) => item.code === code)
    const ids = stale || !evidence.length ? coverage[key] : issue?.related
    const reason = stale ? "stale" : issue ? code : "not-run"
    for (const id of ids ?? []) {
      // A page can lack both lifecycle checks as well as its own trigger.
      if (required) gaps.push({ id, reason, required })
      else if (!gaps.some((gap) => gap.id === id)) gaps.push({ id, reason })
    }
  }
  return gaps
}
