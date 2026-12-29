import type { Inspection, VerificationPlan } from "./change-select.ts"
import { lifecycleEvidence, ordinaryCommands } from "./command-proof.ts"
import { currentSteps, installedObservation, installedRequirement } from "./installed-proof.ts"
import { isInput, showsPage } from "./journey.ts"
import { type Diagnostic, matchesId, type TestRef } from "./protocol.ts"
import type { TestReceipt } from "./tests.ts"

export type Status = "passed" | "failed" | "blocked" | "incomplete" | "stale"
type Grade = "native-input" | "browser-triggered" | "simulated" | "not-run"
export type Scenario = NonNullable<TestReceipt["scenarios"]>[number]
export type GradedReceipt = TestReceipt & { status: Status }
type Candidate = Pick<GradedReceipt, "layer" | "status" | "stale" | "scenarios">
type BrowserCase = { readonly id: string; readonly name: string; readonly installed: boolean }

export interface Requirement {
  readonly id: string
  readonly required:
    "keyboard.press" | "menu.choose" | NonNullable<ReturnType<typeof installedRequirement>>
  readonly installedScenario?: string
  readonly browserCases?: readonly BrowserCase[]
  readonly registrations: readonly string[]
}

export function requirements(
  { nodes }: Pick<Inspection, "nodes">,
  plan: Pick<VerificationPlan, "affected">,
) {
  const affected = new Set(plan.affected.ids)
  // A selected installed case must establish all the commands it declares,
  // including commands whose source did not change.
  const installed = plan.affected.tests.filter(
    (test) => test.layer === "browser" && test.installation,
  )
  const commands = new Set(
    nodes
      .filter(({ type }) => type === "Browser.PopupCommand" || type === "Chrome.ContentCommand")
      .map(({ id }) => id),
  )
  const covered = new Set(
    installed.flatMap((test) => test.covers?.filter((id) => commands.has(id)) ?? []),
  )
  const result: Requirement[] = []
  const browserCases = plan.affected.tests.flatMap((test) =>
    test.layer === "browser" && test.name
      ? [{ id: test.id, name: test.name, installed: !!test.installation }]
      : [],
  )
  for (const node of nodes) {
    const { id, type } = node
    if (!affected.has(id) && !covered.has(id)) continue
    if (type === "Browser.Command" || type === "Browser.ContextMenu") {
      result.push({
        id,
        required: type === "Browser.Command" ? "keyboard.press" : "menu.choose",
        registrations: [id],
      })
      continue
    }
    const required = installedRequirement(node)
    if (!required) continue
    // A case owned by a different resource can still exercise this host's
    // control. The receipt must establish the host and command independently.
    const page = required === "popup.open" || required === "newTab.open"
    const registrations = installed.filter(
      (test) =>
        matchesId(test, id) ||
        ((page || required === "page.expectScript") &&
          test.covers?.some((key) => covered.has(key) && key.startsWith(`${id}/`))),
    )
    for (const test of registrations) {
      if (test.name)
        result.push({
          id,
          required,
          registrations: [test.id],
          installedScenario: test.name,
          browserCases: browserCases.filter((item) => item.id === test.id),
        })
    }
    if (!page) continue
    const owners = [id, ...node.uses.map((edge) => edge.id)]
    // Another resource's scenario can open the new tab to show what it changed.
    if (required === "newTab.open") {
      for (const test of plan.affected.tests)
        if (test.layer === "browser" && !test.installation && test.uses?.includes("newTab"))
          if (!owners.includes(test.id)) owners.push(test.id)
    }
    const ordinary = plan.affected.tests.some(
      (test) =>
        owners.includes(test.id) &&
        !test.installation &&
        (test.layer === "browser" || test.layer === "chrome" || test.layer === "toolbar"),
    )
    if (registrations.length && !ordinary) continue
    const cases = browserCases.filter((item) => owners.includes(item.id))
    result.push({
      id,
      required,
      registrations: owners,
      ...(cases.some((item) => item.installed) && { browserCases: cases }),
    })
  }
  return result
}

function scenarioStatus(scenarios: readonly Scenario[]): Status {
  if (scenarios.some((scenario) => scenario.status === "failed")) return "failed"
  if (scenarios.some((scenario) => scenario.status === "blocked")) return "blocked"
  return scenarios.length && scenarios.every((scenario) => scenario.steps.length)
    ? "passed"
    : "incomplete"
}

// A failed receipt can mean either a case failed or the group itself was
// invalid. Check the ordered catalog and failure indexes before separating cases.
export function completeGroup(
  receipt: TestReceipt,
  tests: readonly Pick<TestRef, "name">[],
): receipt is TestReceipt & { readonly scenarios: readonly Scenario[] } {
  const { attempted, passed, failed, failedCases, scenarios } = receipt
  if (
    !scenarios ||
    !tests.length ||
    attempted !== tests.length ||
    scenarios.length !== attempted ||
    passed + failed !== attempted ||
    failedCases.length !== failed
  )
    return false
  let failures = 0
  for (const [index, scenario] of scenarios.entries()) {
    if (scenario.name !== tests[index]?.name) return false
    if (scenario.status === "passed") {
      if (scenario.failedStep !== undefined || scenario.code !== undefined) return false
    } else if (failedCases[failures++] !== index + 1) return false
  }
  return failures === failed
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
  if (receipt.layer === "browser")
    return completeGroup(receipt, tests) ? scenarioStatus(receipt.scenarios) : "failed"
  if (receipt.attempted !== tests.length || receipt.passed + receipt.failed !== tests.length)
    return "failed"
  return receipt.failed ? "failed" : "passed"
}

function native({ mode, mechanism }: Scenario["steps"][number]) {
  return mode === "native" && mechanism === "x11"
}

export function receiptGrade(receipt: TestReceipt): Grade {
  if (receipt.layer === "chrome" || receipt.layer === "toolbar") return "browser-triggered"
  if (receipt.layer !== "browser") return "simulated"
  const steps = receipt.scenarios?.flatMap(currentSteps)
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
function observation({ id, required, installedScenario }: Requirement, scenario: Scenario) {
  if (scenario.status !== "passed") return
  if (installedScenario !== undefined) {
    if (
      scenario.name !== installedScenario ||
      required === "keyboard.press" ||
      required === "menu.choose"
    )
      return
    const observed = installedObservation(id, required, scenario)
    return observed && { grade: "browser-triggered" as const, ...observed }
  }
  const steps = currentSteps(scenario)
  // A popup and a new tab are documents of their own. Opening one is its own trigger.
  const popup = required === "popup.open" || required === "newTab.open"
  let grade: Grade | undefined
  // A probe is local to one scenario and identifies a selector in one document.
  // Freeze the last known state at the trigger. Two assertions after it prove nothing.
  let probes = new Map<number, boolean>()
  let before = new Map<number, boolean>()
  for (const step of steps) {
    const { op, mode, resource, probe, control } = step
    if (
      op === "keyboard.press" ||
      op === "menu.choose" ||
      op === "popup.open" ||
      op === "newTab.open"
    ) {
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
      op === "page.reload" ||
      op === "page.back" ||
      op === "page.press" ||
      op === "newTab.leave" ||
      op === "browser.restart" ||
      op === "browser.restore" ||
      // Reloading a new tab opens the same page again, so it only ends another trigger.
      (required !== "newTab.open" && op === "newTab.reload") ||
      (!popup &&
        (op === "popup.click" ||
          op === "newTab.click" ||
          op === "newTab.fill" ||
          (op === "newTab.control" && control && isInput(control))))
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
        (required === "popup.open" && op === "popup.expectText" && mode === "browser") ||
        (required === "newTab.open" &&
          (op === "newTab.expectText" ||
            op === "newTab.expectAttached" ||
            (op === "newTab.control" && !!control && showsPage(control)))))
    ) {
      return { grade, outcome: op }
    }
  }
}

function candidate(requirement: Requirement, receipt: GradedReceipt): Candidate | undefined {
  const { registrations, installedScenario, browserCases } = requirement
  if (!registrations.includes(receipt.id)) return
  if (receipt.layer !== "browser") {
    if (
      installedScenario === undefined &&
      requirement.required === "popup.open" &&
      (receipt.layer === "chrome" || receipt.layer === "toolbar")
    )
      return receipt
    return
  }
  if (!browserCases) return receipt
  const cases = browserCases.filter((item) => item.id === receipt.id)
  const eligible = (item: BrowserCase) =>
    installedScenario === undefined
      ? !item.installed
      : item.installed && item.name === installedScenario
  if (!cases.some(eligible)) return
  if (receipt.stale || receipt.status === "stale") return { ...receipt, status: "stale" }
  if (receipt.status === "incomplete") return receipt
  if (
    !completeGroup(receipt, cases) ||
    scenarioStatus(receipt.scenarios) !== receipt.status ||
    receipt.scenarios.some((scenario) => scenario.status === "passed" && !scenario.steps.length)
  )
    return { ...receipt, status: "failed" }
  const scenarios = receipt.scenarios.filter((_, index) => {
    const item = cases[index]
    return item && eligible(item)
  })
  return { layer: receipt.layer, stale: false, scenarios, status: scenarioStatus(scenarios) }
}

export function evaluate(requirement: Requirement, receipts: readonly GradedReceipt[]) {
  const { id, required } = requirement
  const candidates = receipts.flatMap((receipt) => candidate(requirement, receipt) ?? [])
  for (const receipt of candidates) {
    if (receipt.status !== "passed" || receipt.stale) continue
    for (const scenario of receipt.scenarios ?? []) {
      const observed = observation(requirement, scenario)
      if (observed)
        return { id, required, status: "passed", scenario: scenario.name, ...observed } as const
    }
  }
  if (
    candidates.some(
      ({ layer, status, stale }) =>
        !stale && (layer === "chrome" || layer === "toolbar") && status === "passed",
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
    ...(requirement.installedScenario && { scenario: requirement.installedScenario }),
    reason: candidates.length ? "missing-outcome" : "missing-test",
  } as const
}

const nativeGuidance =
  "Register a BrowserTest scenario for this resource. After native input, check clipboard, storage or a change in the same DOM selector."
const triggerGuidance = {
  "popup.open": "Register a popup scenario with an observed result in lapel.tests.ts.",
  "newTab.open": "Register a new tab scenario with an observed result in lapel.tests.ts.",
  "keyboard.press": nativeGuidance,
  "menu.choose": nativeGuidance,
  "worker.run": "Observe a cold worker restart or check an installed worker action reply.",
  "popup.command":
    "Declare the popup command in covers and check a change after its named click or keypress.",
  "overlay.command":
    "Confirm the script, then check a change after the overlay command’s named click or keypress.",
  "popup.automatic":
    "Declare it in covers, open the popup and check a rendered text or a stored value before any input.",
  "overlay.automatic":
    "Declare it in covers, open the page, confirm the script and check a rendered text or a stored value before any input.",
  "worker.action": "Check this exact action reply from an authorized installed popup or document.",
  "page.expectScript": "Check script execution and a subsequent outcome in the same document.",
}

interface AssessOptions {
  readonly nodes: Inspection["nodes"]
  /** The cases that ran, in catalog order. */
  readonly tests: readonly TestRef[]
  readonly strict?: boolean
}

export function assess(
  required: readonly Requirement[],
  receipts: readonly GradedReceipt[],
  coverage: VerificationPlan["coverage"],
  { nodes, tests, strict }: AssessOptions = { nodes: [], tests: [] },
) {
  const {
    directPopupCommands,
    missingBrowser,
    unverifiedEntries,
    unverifiedActions,
    unverifiedCommands,
    unverifiedAutomatic,
  } = coverage
  const phase = "scenarios"
  const diagnostics: Diagnostic["fields"][] = []
  const triggers = required.map((trigger) => evaluate(trigger, receipts))
  for (const item of triggers) {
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
      next: triggerGuidance[item.required],
    })
  }

  const missingCommands = directPopupCommands.filter((id) => missingBrowser.includes(id))
  for (const id of missingCommands) {
    diagnostics.push({
      code: "VerifyMissingPopupCommand",
      phase,
      resource: id,
      message: "The changed popup command has no matching browser registration.",
      next: "Cover this command in an installed scenario or register Test.toolbar for it in lapel.tests.ts.",
    })
  }
  if (!receipts.length)
    diagnostics.push({
      code: "VerifyEmpty",
      phase,
      message: "No registered scenarios were selected.",
      next: "Inspect lapel.tests.ts and the selection with lapel verify --clean --plan --json.",
    })

  // A direct reply can satisfy a worker registration but says nothing about cold startup.
  const commandEvidence = ordinaryCommands(nodes, tests, receipts)
  const verified = new Set<string>(commandEvidence.map((item) => item.id))
  for (const item of triggers) {
    if (item.status !== "passed" || !("outcome" in item)) continue
    if (item.required !== "worker.run" || item.outcome === "background.expectRunning")
      verified.add(item.id)
  }
  const entries = unverifiedEntries?.filter((id) => !verified.has(id))
  const actions = unverifiedActions?.filter((id) => !verified.has(id))
  if (entries?.length)
    diagnostics.push({
      code: "VerifyUnverifiedEntries",
      phase,
      related: entries,
      message: "Scenario results do not establish custom worker or automatic script startup.",
      next: "Check cold worker startup and matching pages in an isolated browser with the packaged extension.",
    })

  if (actions?.length)
    diagnostics.push({
      code: "VerifyUnverifiedActions",
      phase,
      related: actions,
      message: "No installed scenario established a reply for these worker actions.",
      next: triggerGuidance["worker.action"],
    })

  const commands = unverifiedCommands?.filter((id) => !verified.has(id))
  if (commands?.length)
    diagnostics.push({
      code: "VerifyUnverifiedCommands",
      phase,
      related: commands,
      message: "These commands lack a verified user interaction.",
      next: "For interactive commands, name the click or keypress and check the resulting UI or storage change. Check automatic reads separately at startup or on navigation.",
    })

  const automatic = unverifiedAutomatic?.filter((id) => !verified.has(id))
  if (automatic?.length)
    diagnostics.push({
      code: "VerifyUnverifiedAutomatic",
      phase,
      related: automatic,
      message: "No scenario showed what these pages do by themselves after opening.",
      next: "Declare each one in covers, open its page and check a rendered text or stored value before any input.",
    })

  const lifecycle = lifecycleEvidence(coverage, tests, receipts)
  const unproven = (ids: readonly string[] | undefined, kind: string) =>
    ids?.filter((id) => !lifecycle.some((item) => item.id === id && item.required === kind)) ?? []
  const persistence = unproven(coverage.unverifiedPersistence, "lifecycle.persistence")
  if (persistence.length)
    diagnostics.push({
      code: "VerifyLifecyclePersistence",
      phase,
      related: persistence,
      message: "No scenario left these pages right after an edit and then found the result.",
      next: "Close, leave, reload or restart in the step after the edit, open the page again and check the changed value.",
    })
  const refusal = unproven(coverage.unverifiedRefusal, "lifecycle.refusal")
  if (refusal.length)
    diagnostics.push({
      code: "VerifyLifecycleRefusal",
      phase,
      related: refusal,
      message: "No scenario refused a storage write these pages made.",
      next: "Call refuseWrites on the open page, make an edit and confirm the refusal with expectInjected.",
    })

  const statuses = new Set<Status>(receipts.map((receipt) => receipt.status))
  for (const item of triggers) statuses.add(item.status)
  if (!receipts.length || missingCommands.length) statuses.add("incomplete")
  if (
    strict &&
    [entries, actions, commands, automatic, persistence, refusal].some((ids) => ids?.length)
  )
    statuses.add("incomplete")
  const status: Status =
    (["stale", "failed", "incomplete", "blocked"] as const).find((status) =>
      statuses.has(status),
    ) ?? "passed"
  // Keep the triggers first: a report pairs them with their requirements by position.
  return { status, diagnostics, evidence: [...triggers, ...commandEvidence, ...lifecycle] }
}
