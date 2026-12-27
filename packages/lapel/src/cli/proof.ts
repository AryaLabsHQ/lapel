import type { Inspection, VerificationPlan } from "./change-select.ts"
import type { Diagnostic, TestRef } from "./protocol.ts"
import type { TestReceipt } from "./tests.ts"

export type Status = "passed" | "failed" | "blocked" | "incomplete" | "stale"
type Grade = "native-input" | "browser-triggered" | "simulated" | "not-run"
type Scenario = NonNullable<TestReceipt["scenarios"]>[number]

export interface Requirement {
  readonly id: string
  readonly required: "keyboard.press" | "menu.choose" | "popup.open"
  readonly registrations: readonly string[]
}

export function requirements({ nodes }: Inspection, plan: VerificationPlan) {
  const affected = new Set(plan.affected.ids)
  const result: Requirement[] = []
  for (const node of nodes) {
    const { id, type } = node
    if (!affected.has(id)) continue
    if (type === "Browser.Command" || type === "Browser.ContextMenu") {
      result.push({
        id,
        required: type === "Browser.Command" ? "keyboard.press" : "menu.choose",
        registrations: [id],
      })
    } else if (type === "Browser.Popup") {
      const commands = node.uses.map((edge) => edge.id)
      result.push({ id, required: "popup.open", registrations: [id, ...commands] })
    }
  }
  return result
}

// Local and runner observations are validated before grading. A group cannot earn credit by
// passing a different registration, dropping cases or returning zero attempts.
export function receiptStatus(
  receipt: TestReceipt,
  tests: readonly TestRef[],
  revision: string,
): Status {
  if (receipt.stale || receipt.revision !== revision) return "stale"
  if (!tests.length || tests.some((test) => test.id !== receipt.id || test.layer !== receipt.layer))
    return "failed"
  if (receipt.attempted !== tests.length || receipt.passed + receipt.failed !== tests.length)
    return "failed"
  if (receipt.layer !== "browser") return receipt.failed ? "failed" : "passed"
  const scenarios = receipt.scenarios
  if (
    !scenarios ||
    scenarios.length !== tests.length ||
    scenarios.some((scenario, index) => scenario.name !== tests[index]?.name) ||
    scenarios.filter((scenario) => scenario.status === "passed").length !== receipt.passed ||
    scenarios.some((scenario) => scenario.status === "failed")
  )
    return "failed"
  if (scenarios.some((scenario) => scenario.status === "blocked")) return "blocked"
  return scenarios.every((scenario) => scenario.steps.length) ? "passed" : "incomplete"
}

function native({ mode, mechanism }: Scenario["steps"][number]) {
  return mode === "native" && mechanism === "x11"
}

export function receiptGrade(receipt: TestReceipt): Grade {
  if (receipt.layer === "chrome" || receipt.layer === "toolbar") return "browser-triggered"
  if (receipt.layer !== "browser") return "simulated"
  const steps = receipt.scenarios?.flatMap(({ steps }) => steps)
  if (!steps?.length) return "not-run"
  if (
    steps.some(
      (step) =>
        native(step) &&
        (step.op === "keyboard.press" || step.op === "menu.choose" || step.op === "popup.open"),
    )
  )
    return "native-input"
  return steps.some((step) => step.mode === "browser") ? "browser-triggered" : "simulated"
}

// Require an effect in the same scenario after the matching input. Another
// trigger or navigation breaks attribution, even if the final assertion passes.
function observation({ id, required }: Requirement, { steps }: Scenario) {
  const popup = required === "popup.open"
  let grade: Grade | undefined
  // A probe is local to one scenario and identifies a selector in one document.
  // Freeze the last known state at the trigger. Two assertions after it prove nothing.
  let probes = new Map<number, boolean>()
  let before = new Map<number, boolean>()
  for (const step of steps) {
    const { op, mode, resource, probe } = step
    if (op === "keyboard.press" || op === "menu.choose" || op === "popup.open") {
      before = probes
      probes = new Map()
      grade =
        op === required && resource === id
          ? native(step)
            ? "native-input"
            : popup && mode === "browser"
              ? "browser-triggered"
              : undefined
          : undefined
    } else if (
      op === "page.open" ||
      op === "page.navigate" ||
      op === "page.click" ||
      op === "page.selectText" ||
      (!popup && op === "popup.click")
    ) {
      grade = undefined
      probes.clear()
    } else if (
      mode === "browser" &&
      probe !== undefined &&
      (op === "page.expectAttached" || op === "page.expectAbsent")
    ) {
      const present = op === "page.expectAttached"
      if (grade === "native-input" && !popup && before.get(probe) === !present)
        return { grade, outcome: op }
      probes.set(probe, present)
    } else if (
      grade &&
      ((op === "clipboard.expectText" && native(step)) ||
        ((op === "storage.expect" || op === "storage.expectFields") && mode === "browser") ||
        (popup && op === "popup.expectText" && mode === "browser"))
    ) {
      return { grade, outcome: op }
    }
  }
}

export function evaluate(
  requirement: Requirement,
  receipts: readonly (TestReceipt & { status: Status })[],
) {
  const { id, required, registrations } = requirement
  const candidates = receipts.filter(
    (receipt) =>
      registrations.includes(receipt.id) &&
      (receipt.layer === "browser" ||
        (required === "popup.open" && (receipt.layer === "chrome" || receipt.layer === "toolbar"))),
  )
  for (const receipt of candidates) {
    if (receipt.status !== "passed") continue
    for (const scenario of receipt.scenarios ?? []) {
      const observed = observation(requirement, scenario)
      if (observed)
        return { id, required, status: "passed", scenario: scenario.name, ...observed } as const
    }
  }
  if (
    candidates.some(
      ({ layer, status }) => (layer === "chrome" || layer === "toolbar") && status === "passed",
    )
  )
    return {
      id,
      required,
      status: "passed",
      grade: "browser-triggered",
      outcome: "fixture",
    } as const
  const status =
    candidates.find((candidate) => candidate.status !== "passed")?.status ?? "incomplete"
  return {
    id,
    required,
    status,
    grade: "not-run",
    reason: candidates.length ? "missing-outcome" : "missing-test",
  } as const
}

export function assess(
  required: readonly Requirement[],
  receipts: readonly (TestReceipt & { status: Status })[],
  { directPopupCommands, missingBrowser, unverifiedEntries }: VerificationPlan["coverage"],
) {
  const phase = "scenarios"
  const diagnostics: Diagnostic["fields"][] = []
  const evidence = required.map((trigger) => evaluate(trigger, receipts))
  for (const item of evidence) {
    if (item.status !== "incomplete") continue
    diagnostics.push({
      code: item.reason === "missing-test" ? "VerifyMissingTrigger" : "VerifyMissingOutcome",
      phase,
      resource: item.id,
      field: item.required,
      message:
        item.reason === "missing-test"
          ? "No matching browser test covered the reachable trigger."
          : "The driver did not observe the required trigger followed by its effect.",
      next:
        item.required === "popup.open"
          ? "Register a popup scenario with an observed result in lapel.tests.ts."
          : "Register a BrowserTest scenario for this resource. After native input, check clipboard, storage or a change in the same DOM selector.",
    })
  }

  const missingCommands = directPopupCommands.filter((id) => missingBrowser.includes(id))
  for (const id of missingCommands) {
    diagnostics.push({
      code: "VerifyMissingPopupCommand",
      phase,
      resource: id,
      message: "The changed popup command has no matching browser registration.",
      next: "Register Test.toolbar for this command in lapel.tests.ts, then rerun verification.",
    })
  }
  if (!receipts.length)
    diagnostics.push({
      code: "VerifyEmpty",
      phase,
      message: "No registered scenarios were selected.",
      next: "Inspect lapel.tests.ts and the selection with lapel verify --clean --plan --json.",
    })

  if (unverifiedEntries?.length)
    diagnostics.push({
      code: "VerifyUnverifiedEntries",
      phase,
      related: unverifiedEntries,
      message: "Scenario results do not establish custom worker or automatic script startup.",
      next: "Check cold worker startup and matching pages in an isolated browser with the packaged extension.",
    })

  const statuses = new Set<Status>(receipts.map((receipt) => receipt.status))
  for (const item of evidence) statuses.add(item.status)
  if (!receipts.length || missingCommands.length) statuses.add("incomplete")
  const status: Status =
    (["stale", "failed", "incomplete", "blocked"] as const).find((status) =>
      statuses.has(status),
    ) ?? "passed"
  return { status, diagnostics, evidence }
}
