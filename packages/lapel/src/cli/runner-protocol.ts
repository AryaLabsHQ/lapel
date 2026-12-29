import { isDeepStrictEqual } from "node:util"
import { Result, Schema, SemVer } from "effect"
import { BrowserOperation } from "../testing/protocol.ts"
import { needsNative, toolbarUnavailable } from "./browser-driver.ts"
import { validFailures } from "./failure.ts"
import { installationResources, missingOutcome, validInstallation } from "./installed-proof.ts"
import { probeValidator } from "./journey.ts"
import { expected, validObservation } from "./observations.ts"
import { extensionPages, isExpectation, validInput } from "./page-journey.ts"
import { appliesTo, TargetName, type TestRef } from "./protocol.ts"
import { TestReceipt } from "./tests.ts"
import { Revision } from "./trace-protocol.ts"
import { collectVisuals } from "./visual.ts"

function increasing(values: readonly number[]) {
  return values.every((value, index) => value > (values[index - 1] ?? -1))
}

const RunnerJob = Schema.Struct({
  protocol: Schema.Literal(1),
  id: Schema.String.check(Schema.isUUID(4)),
  target: TargetName,
  revision: Revision,
  declarations: Revision,
  inspectionSha256: Revision,
  artifactSha256: Revision,
  planSha256: Revision,
  toolchain: Schema.Struct({
    bun: Schema.String.check(
      Schema.isMaxLength(64),
      Schema.makeFilter((v) => Result.isSuccess(SemVer.parse(v))),
    ),
    lapelSha256: Revision,
    lockfileSha256: Schema.NullOr(Revision),
  }),
  selection: Schema.Array(Schema.Int).check(Schema.makeFilter(increasing)),
})
export type RunnerJob = typeof RunnerJob.Type

const Browser = Schema.Struct({
  target: TargetName,
  version: Schema.String.check(Schema.isMaxLength(32)),
  native: Schema.Boolean,
})
type Browser = typeof Browser.Type
const RunnerReply = Schema.Union([
  Schema.Struct({
    job: RunnerJob,
    status: Schema.Literal("blocked"),
    code: Schema.optionalKey(Schema.Literal("LAPEL_INSTALLATION_OFFLINE")),
  }),
  Schema.Struct({
    job: RunnerJob,
    status: Schema.Literal("failed"),
    code: Schema.optionalKey(
      Schema.Literals([
        "VerifyRunnerInputs",
        "VerifyRunnerBuild",
        "VerifyRunnerReceipt",
        "LAPEL_SAFARI_INSTALL",
        "LAPEL_SAFARI_TEARDOWN",
      ]),
    ),
  }),
  Schema.Struct({
    job: RunnerJob,
    status: Schema.Literal("stale"),
    field: Schema.Literals([
      "target",
      "revision",
      "declarations",
      "bun",
      "lapel",
      "lockfile",
      "inspection",
      "archive",
    ]),
  }),
  Schema.Struct({
    job: RunnerJob,
    status: Schema.Literal("executed"),
    platform: Schema.Literals(["linux", "darwin"]),
    browser: Browser,
    receipts: Schema.Array(TestReceipt),
  }),
])
export type RunnerReply = typeof RunnerReply.Type

// Keep parse errors (which include offending values) out of the host and worker reports.
const parseJob = Schema.decodeUnknownOption(RunnerJob, { onExcessProperty: "error" })
const parseReply = Schema.decodeUnknownOption(RunnerReply, { onExcessProperty: "error" })
function invalid(): never {
  throw new Error("Invalid verification runner message")
}

export function decodeRunnerJob(value: unknown): RunnerJob {
  const job = parseJob(value)
  return job._tag === "Some" ? job.value : invalid()
}

export function runnerPlatform(target: RunnerJob["target"]) {
  return target === "safari" ? "darwin" : "linux"
}

function supported({ target, version, native }: Browser) {
  const major = Number.parseInt(version, 10)
  switch (target) {
    case "safari":
      return !native && major >= 27 && /^[1-9]\d{1,3}(?:\.\d{1,6}){0,3}$/.test(version)
    case "chrome":
      return major >= 106 && /^[1-9]\d{1,3}(?:\.\d{1,6}){1,3}$/.test(version)
    case "firefox":
      return major >= 153 && /^[1-9]\d{1,3}(?:\.\d{1,6}){1,3}(?:[ab]\d{1,3}|esr)?$/.test(version)
  }
}

type Scenario = NonNullable<TestReceipt["scenarios"]>[number]
type Resources = ReturnType<typeof installationResources>
const isFailure = Schema.is(
  Schema.Union([BrowserOperation, Schema.Literals(["session", "effect", "trigger", "assertion"])]),
)

const triggers = {
  "keyboard.press": "Browser.Command",
  "menu.choose": "Browser.ContextMenu",
  "popup.open": "Browser.Popup",
  "newTab.open": "Chrome.NewTab",
}

function validScenario(scenario: Scenario, test: TestRef, browser: Browser, resources: Resources) {
  const { name, steps, status, failedStep } = scenario
  if (name !== test.name || !test.uses || steps.length > 256) return false
  const { refusal } = scenario
  if (
    refusal &&
    (status === "passed" || !test.uses.includes(refusal.operation.split(".")[0] ?? ""))
  )
    return false
  if (
    scenario.session !== undefined &&
    (status !== "failed" ||
      !!test.installation ||
      !(failedStep === "session"
        ? !steps.length
        : failedStep === "browser.restart" || failedStep === "browser.restore"))
  )
    return false
  if (scenario.code !== undefined) {
    if (!test.installation || steps.length || failedStep !== "session") return false
    if (scenario.code === "LAPEL_PREVIOUS_ZIP" && !test.installation.previous) return false
    if (status !== (scenario.code === "LAPEL_INSTALLATION_OFFLINE" ? "blocked" : "failed"))
      return false
  }
  if (test.installation)
    return (
      browser.target === "chrome" &&
      steps.every((step) => validObservation(browser, step, true)) &&
      validInstallation(scenario, test, resources)
    )
  if (scenario.previousSha256 !== undefined) return false
  // SafariDriver can install the extension but cannot perform a scenario,
  // including a popup-only scenario that needs no keyboard or clipboard.
  if (browser.target === "safari")
    return status === "blocked" && failedStep === "native" && !steps.length
  if (!browser.native && (browser.target === "firefox" || needsNative(test)))
    return status === "blocked" && failedStep === "display" && !steps.length

  let triggered = false
  let asserted = false
  let opened = false
  let refused = 0
  let confirmed = 0
  const pages = extensionPages()
  const tabs = new Set<number>()
  const validProbe = probeValidator()
  for (const step of steps) {
    const { op, resource, tab, fault } = step
    if (!validProbe(step)) return false
    if (fault === "refuse") refused++
    if (fault === "expect" && ++confirmed > refused) return false
    if (fault === "recover" && !refused) return false
    if (op === "newTab.open") {
      if (tab === undefined || tabs.has(tab)) return false
      tabs.add(tab)
    } else if (op.startsWith("newTab.") && op !== "newTab.close" && !pages.of(step)) return false
    // The fixture opens once, before anything acts on it. New tabs and storage need none.
    if (op === "page.open") {
      if (opened) return false
      opened = true
    } else if (!opened && /^(page|keyboard|menu|popup|clipboard)\./.test(op)) return false
    if (!test.uses.includes(op.split(".")[0] ?? "") || !validObservation(browser, step))
      return false
    if (
      op === "keyboard.press" ||
      op === "menu.choose" ||
      op === "popup.open" ||
      op === "newTab.open"
    ) {
      if (resource === undefined || resources.get(resource)?.type !== triggers[op]) return false
      // A scenario may open the popup or a new tab as well as its own target.
      if (resource === test.id) triggered = true
      else if (op === "keyboard.press" || op === "menu.choose") return false
    } else if (op === "storage.expect" || op === "storage.expectFields") {
      if (!resource || resources.get(resource)?.type !== "Browser.Storage") return false
    } else if (op === "browser.restart" || op === "browser.restore") {
      // Chrome is new again, so the fixture has to be opened once more.
      opened = false
      if (op === "browser.restore" && resources.get(resource ?? "")?.type !== "Chrome.NewTab")
        return false
    } else if (resource !== undefined && !validInput(resources, test, pages.of(step), step))
      return false
    pages.after(step)
    if (triggered && isExpectation(step)) asserted = true
  }
  // A refused operation never reached the browser, so any browser can report it.
  if (
    Schema.is(BrowserOperation)(failedStep) &&
    !expected(browser.target, failedStep, false) &&
    scenario.refusal?.operation !== failedStep
  )
    return false
  if (status === "blocked")
    return (
      Schema.is(BrowserOperation)(failedStep) && test.uses.includes(failedStep.split(".")[0] ?? "")
    )
  if (status === "failed") return isFailure(failedStep)
  return (
    status === "passed" &&
    failedStep === undefined &&
    asserted &&
    (!refused || refused === confirmed)
  )
}

function validGroup(
  receipt: TestReceipt,
  tests: readonly TestRef[],
  browser: Browser,
  resources: Resources,
) {
  const {
    id,
    layer,
    attempted,
    passed,
    failed,
    failedCases,
    scenarios,
    clipboard,
    clipboardAttempts,
  } = receipt
  const fixture = layer === "chrome" || layer === "toolbar"
  const blocked = toolbarUnavailable(browser, layer)
  if (
    tests.some((test) => test.id !== id || test.layer !== layer || !appliesTo(test, browser.target))
  )
    return false
  if (attempted !== (blocked ? 0 : tests.length) || passed + failed !== attempted) return false
  if (
    failedCases.length !== failed ||
    !increasing(failedCases) ||
    failedCases.some((n) => n > attempted) ||
    !validFailures(receipt, tests, browser.target)
  )
    return false
  if (fixture && !blocked)
    return (
      scenarios === undefined &&
      clipboard === "fixture" &&
      clipboardAttempts !== undefined &&
      (failed > 0 || clipboardAttempts !== null)
    )
  if (clipboard !== undefined || clipboardAttempts !== undefined) return false
  if (layer !== "browser") return scenarios === undefined
  if (scenarios?.length !== attempted) return false
  const failures = new Set(failedCases)
  return scenarios.every((scenario, index) => {
    const test = tests[index]
    const missing = receipt.failures?.find((f) => f.case === index + 1)?.missingOutcome
    return (
      test &&
      failures.has(index + 1) === (scenario.status !== "passed") &&
      validScenario(scenario, test, browser, resources) &&
      (!missing || missing === missingOutcome(scenario, test, resources))
    )
  })
}

export function groupTests(tests: readonly TestRef[]) {
  return Map.groupBy(tests, ({ id, layer }) => JSON.stringify([id, layer]))
}

export function decodeRunnerReply(
  value: unknown,
  job: RunnerJob,
  tests: readonly TestRef[],
  nodes: Parameters<typeof installationResources>[0],
): RunnerReply {
  const reply = parseReply(value)
  if (reply._tag === "None" || !isDeepStrictEqual(reply.value.job, job)) return invalid()
  if (
    reply.value.status === "failed" &&
    reply.value.code?.startsWith("LAPEL_SAFARI_") &&
    job.target !== "safari"
  )
    return invalid()
  if (
    reply.value.status === "blocked" &&
    reply.value.code &&
    (job.target !== "chrome" || !tests.length || !tests.every((test) => test.installation))
  )
    return invalid()
  if (reply.value.status !== "executed") return reply.value

  const { platform, browser, receipts } = reply.value
  if (
    platform !== runnerPlatform(job.target) ||
    browser.target !== job.target ||
    !supported(browser)
  )
    return invalid()
  collectVisuals(receipts)
  const groups = groupTests(tests)
  if (job.selection.length !== tests.length || receipts.length !== groups.size) return invalid()
  const resources = installationResources(nodes)
  let index = 0
  for (const group of groups.values()) {
    const receipt = receipts[index++]
    if (
      !receipt ||
      receipt.stale ||
      receipt.revision !== job.revision ||
      !validGroup(receipt, group, browser, resources)
    )
      return invalid()
  }
  return reply.value
}
