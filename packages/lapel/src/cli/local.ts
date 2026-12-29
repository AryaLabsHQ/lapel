import { type TargetName, targetLabels } from "../target.ts"
import {
  type BrowserSession,
  type Menus,
  needsNative,
  openBrowser,
  toolbarUnavailable,
} from "./browser-driver.ts"
import type { Inspection, VerificationPlan } from "./change-select.ts"
import { browserCheck } from "./doctor.ts"
import { requireOffline } from "./installed-scenario.ts"
import { evaluate, type Requirement, requirements } from "./proof.ts"
import { Diagnostic, type TestRef } from "./protocol.ts"
import { type TestReceipt, testRefs } from "./tests.ts"
import { rerun, type VerificationRequest } from "./verify-report.ts"

/** A case that was selected but not run here. It is never evidence. */
export interface Skip {
  readonly id: string
  readonly name: string
  readonly reason: string
  readonly rerun: string
}

function isolated() {
  try {
    requireOffline("chrome")
    return true
  } catch {
    return false
  }
}

/** Why this machine cannot run a case. Undefined when it can. */
export function skipReason(
  { layer, installation, uses }: TestRef,
  target: TargetName,
  session: Pick<BrowserSession, "native"> | undefined,
  offline = isolated(),
) {
  if (layer !== "browser" && layer !== "chrome" && layer !== "toolbar") return
  if (!session) return `${targetLabels[target]} is not installed or could not start here.`
  if (installation) return offline ? undefined : "Installed scenarios need an isolated Chrome."
  if (target === "safari" && layer !== "chrome")
    return "SafariDriver cannot trigger extension actions. Check this by hand on a prepared Mac."
  if (toolbarUnavailable({ target, native: session.native }, layer))
    return "Firefox toolbar checks need an isolated Linux display."
  if (layer !== "browser" || session.native) return
  if (target === "firefox" || needsNative({ id: "", file: "", layer, ...(uses && { uses }) }))
    return "Native browser input needs an isolated Linux display."
}

// Start the browser only if this machine has it. Lower layers still run without one.
export async function openLocalBrowser(
  target: TargetName,
  unpacked: string,
  menus: Menus,
  selected: readonly TestRef[],
) {
  if ((await browserCheck(target)).status !== "present") return
  const offline = isolated()
  const runnable = selected.filter((test) => offline || !test.installation)
  try {
    return await openBrowser(target, unpacked, runnable.some(needsNative), menus, runnable)
  } catch (error) {
    if (error instanceof Diagnostic && error.fields.code === "LAPEL_DRIVER_UNAVAILABLE") return
    throw error
  }
}

/** Drop the skipped cases from a group's receipt, so it only speaks for what ran. */
export function ranCases(
  receipt: TestReceipt,
  group: readonly TestRef[],
  ran: ReadonlySet<TestRef>,
): TestReceipt {
  const kept = group.flatMap((test, index) => (ran.has(test) ? [index + 1] : []))
  if (kept.length === group.length) return receipt
  const { failedCases, failures, scenarios } = receipt
  const failed = kept.flatMap((number, index) => (failedCases.includes(number) ? [index + 1] : []))
  const details = failures?.flatMap((failure) => {
    const index = kept.indexOf(failure.case)
    return index === -1 ? [] : [{ ...failure, case: index + 1 }]
  })
  const { failures: _, ...rest } = receipt
  return {
    ...rest,
    attempted: kept.length,
    passed: kept.length - failed.length,
    failed: failed.length,
    failedCases: failed,
    ...(scenarios && { scenarios: scenarios.filter((_, index) => kept.includes(index + 1)) }),
    ...(details?.length && { failures: details }),
  }
}

/**
 * What a run with skipped cases is held to. A requirement that only a skipped case could
 * have met is `left` unverified. It neither fails the run nor counts as met.
 */
export function localRequirements(
  catalog: Inspection,
  plan: VerificationPlan,
  all: readonly Requirement[],
  skipped: ReadonlyMap<TestRef, string>,
  receipts: Parameters<typeof evaluate>[1],
) {
  const ids = new Set([...skipped.keys()].map((test) => test.id))
  const tests = plan.affected.tests.filter((test) => !skipped.has(test))
  const same = (a: Requirement, b: Requirement) =>
    a.id === b.id && a.required === b.required && a.installedScenario === b.installedScenario
  const held = requirements(catalog, { affected: { ...plan.affected, tests } }).filter(
    (requirement) =>
      evaluate(requirement, receipts).status !== "incomplete" ||
      !all.some(
        (full) =>
          full.id === requirement.id &&
          full.required === requirement.required &&
          full.registrations.some((id) => ids.has(id)),
      ),
  )
  const left = all.filter((full) => !held.some((requirement) => same(requirement, full)))
  return { held, left }
}

/** A skipped case and the command that runs it, usually in the offline containers. */
export function skip(
  entry: string,
  target: TargetName,
  test: TestRef,
  reason: string,
  { smart, base, plan }: VerificationRequest,
  commit?: string,
): Skip {
  const request: VerificationRequest = {
    base,
    plan,
    ...(smart && { smart }),
    // Only the presence of a previous ZIP matters to the command. Its path never appears.
    ...(target !== "safari" && {
      runner: { ...(test.installation?.previous && { previousZip: "previous" }) },
    }),
  }
  return {
    id: test.id,
    name: test.name ?? test.layer,
    reason,
    rerun: rerun(entry, target, request, commit),
  }
}

/** Installed scenarios never apply to other browsers. Say so instead of leaving them out. */
export async function chromeOnlyTests(entry: string) {
  return (await testRefs(entry)).filter((test) => test.installation)
}
