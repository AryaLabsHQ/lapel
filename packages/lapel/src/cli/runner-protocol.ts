import { isDeepStrictEqual } from "node:util"
import { Result, Schema, SemVer } from "effect"
import { BrowserOperation } from "../testing/protocol.ts"
import { needsNative } from "./browser-driver.ts"
import { appliesTo, TargetName, type TestRef } from "./protocol.ts"
import { TestReceipt } from "./tests.ts"
import { Revision } from "./trace-protocol.ts"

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
  Schema.Struct({ job: RunnerJob, status: Schema.Literals(["stale", "blocked", "failed"]) }),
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

function supported({ target, version }: Browser) {
  const major = Number.parseInt(version, 10)
  switch (target) {
    case "chrome":
      return major >= 106 && /^[1-9]\d{1,3}(?:\.\d{1,6}){1,3}$/.test(version)
    case "firefox":
      return major >= 153 && /^[1-9]\d{1,3}(?:\.\d{1,6}){1,3}(?:[ab]\d{1,3}|esr)?$/.test(version)
  }
}

type Scenario = NonNullable<TestReceipt["scenarios"]>[number]
type Step = Scenario["steps"][number]
type Resources = ReadonlyMap<string, string>
const isFailure = Schema.is(
  Schema.Union([BrowserOperation, Schema.Literals(["session", "effect", "trigger", "assertion"])]),
)

function mode(op: BrowserOperation, target: Browser["target"]): Step["mode"] {
  switch (op) {
    case "keyboard.press":
    case "menu.choose":
    case "clipboard.expectText":
      return "native"
    case "popup.open":
      return target === "firefox" ? "native" : "browser"
    case "popup.click":
      return target === "firefox" ? "browser" : "fixture"
    case "page.open":
    case "page.navigate":
    case "page.selectText":
      return "fixture"
    case "page.click":
    case "page.expectAttached":
    case "page.expectAbsent":
    case "popup.expectText":
    case "popup.close":
    case "background.terminate":
    case "background.expectRunning":
    case "storage.expect":
    case "storage.expectFields":
      return "browser"
  }
}

const triggers = {
  "keyboard.press": "Browser.Command",
  "menu.choose": "Browser.ContextMenu",
  "popup.open": "Browser.Popup",
}

function validScenario(scenario: Scenario, test: TestRef, browser: Browser, resources: Resources) {
  const { name, steps, status, failedStep } = scenario
  if (name !== test.name || !test.uses || steps.length > 256) return false
  if (!browser.native && (browser.target === "firefox" || needsNative(test)))
    return status === "blocked" && failedStep === "display" && !steps.length

  let triggered = false
  let asserted = false
  for (const [index, step] of steps.entries()) {
    const { op, resource, probe } = step
    if ((op === "page.open") !== (index === 0)) return false
    if (!test.uses.includes(op.split(".")[0] ?? "") || step.mode !== mode(op, browser.target))
      return false
    if (step.mode === "native" && !browser.native) return false
    if ((op === "page.expectAttached" || op === "page.expectAbsent") !== (probe !== undefined))
      return false
    if (op === "keyboard.press" || op === "menu.choose" || op === "popup.open") {
      if (resource !== test.id || resources.get(resource) !== triggers[op]) return false
      triggered = true
    } else if (op === "storage.expect" || op === "storage.expectFields") {
      if (!resource || resources.get(resource) !== "Browser.Storage") return false
    } else if (resource !== undefined) return false
    if (triggered && op.includes(".expect")) asserted = true
  }
  if (status === "failed") return isFailure(failedStep)
  return status === "passed" && failedStep === undefined && asserted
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
  const blocked = layer === "toolbar" && browser.target === "firefox" && !browser.native
  if (
    tests.some((test) => test.id !== id || test.layer !== layer || !appliesTo(test, browser.target))
  )
    return false
  if (attempted !== (blocked ? 0 : tests.length) || passed + failed !== attempted) return false
  if (
    failedCases.length !== failed ||
    !increasing(failedCases) ||
    failedCases.some((n) => n > attempted)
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
    return (
      test &&
      failures.has(index + 1) === (scenario.status !== "passed") &&
      validScenario(scenario, test, browser, resources)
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
  nodes: readonly { readonly id: string; readonly type: string }[],
): RunnerReply {
  const reply = parseReply(value)
  if (reply._tag === "None" || !isDeepStrictEqual(reply.value.job, job)) return invalid()
  if (reply.value.status !== "executed") return reply.value

  const { platform, browser, receipts } = reply.value
  if (platform !== "linux" || browser.target !== job.target || !supported(browser)) return invalid()
  const groups = groupTests(tests)
  if (job.selection.length !== tests.length || receipts.length !== groups.size) return invalid()
  const resources = new Map(nodes.map(({ id, type }) => [id, type]))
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
