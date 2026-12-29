import { Schema } from "effect"
import { validId } from "../resource.ts"
import { isTargetName, type TargetName } from "../target.ts"
import { PageControlKind, PopupControlKind, TabControlKind } from "../testing/controls.ts"
import { BrowserOperation, type BrowserStep, ControlKind, Refused } from "../testing/protocol.ts"
import { testLayers } from "../testing.ts"
import { Diagnostic, type TestRef } from "./protocol.ts"
import type { TestReceipt } from "./tests.ts"
import { VisualReceipt } from "./visual-protocol.ts"

const Coordinate = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }))
export const Measurement = Schema.Struct({
  kind: Schema.Literals(["width", "height", "scrollWidth", "lines"]),
  expected: Coordinate,
  actual: Coordinate,
})
export const Assertion = Schema.Literals([
  "toExist",
  "toBeAbsent",
  "toHaveCount",
  "toHaveText",
  "toHaveAttribute",
  "toHaveAttributes",
  "toHaveValue",
  "toBeChecked",
  "toBeDisabled",
  "toBeEnabled",
  "toHaveAccessibleName",
  "toHaveStyle",
])

const localCategories = [
  "missing-coverage",
  "effect",
  "defect",
  "interrupted",
  "assertion",
  "missing",
  "ambiguous",
] as const
const isLocalCategory = Schema.is(Schema.Literals(localCategories))
const edge = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_384 }))
export const Viewport = Schema.Struct({ width: edge, height: edge })
const BrowserError = Schema.Struct({
  context: Schema.Literals(["page", "popup", "worker"]),
  kind: Schema.Literals(["exception", "rejection", "console.error", "console.assert"]),
})
export type BrowserError = typeof BrowserError.Type
export const FailureDetail = Schema.Struct({
  browserError: Schema.optionalKey(BrowserError),
  category: Schema.Literals([
    ...localCategories,
    "browser",
    "blocked",
    "fixture",
    "hidden",
    "disabled",
    "covered",
    "mismatch",
    "duplicate-screenshot",
    "screenshot-limit",
  ]),
  line: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))),
  assertion: Schema.optionalKey(Assertion),
  missingOutcome: Schema.optionalKey(
    Schema.String.check(Schema.makeFilter((id) => id.split("/").every(validId))),
  ),
  step: Schema.optionalKey(BrowserOperation),
  stepIndex: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 }))),
  locator: Schema.optionalKey(Schema.Literals(["selector", "role"])),
  control: Schema.optionalKey(ControlKind),
  measurement: Schema.optionalKey(Measurement),
  viewport: Schema.optionalKey(Viewport),
  visual: Schema.optionalKey(VisualReceipt),
})
export type FailureDetail = typeof FailureDetail.Type

export class BrowserFailure extends Error {
  constructor(readonly detail: FailureDetail) {
    super("Browser step failed")
  }
}

/** Which part of preparing the browser failed. Only these strings reach a report. */
export const SessionProblem = Schema.Literals([
  "The private display did not start.",
  "Chrome did not start.",
  "Chrome did not enable the extension.",
  "Chrome could not open the scenario's page.",
  "Chrome did not quit.",
  "The extension's ID changed after the restart.",
  "Chrome did not bring back the open new tabs.",
])
export type SessionProblem = typeof SessionProblem.Type

export class SessionFailed extends Error {
  constructor(
    readonly problem: SessionProblem,
    options?: ErrorOptions,
  ) {
    super(problem, options)
  }
}

/** Name the part of the session that failed. An error that already explains itself passes. */
export async function duringSession<A>(problem: SessionProblem, run: () => Promise<A>) {
  try {
    return await run()
  } catch (cause) {
    if (
      cause instanceof SessionFailed ||
      cause instanceof BrowserFailure ||
      cause instanceof Refused ||
      cause instanceof Diagnostic
    )
      throw cause
    throw new SessionFailed(problem, { cause })
  }
}

// The worker can report its own Effect failures. Only the driver can supply
// browser operations and measurements.
function localFailure(detail: FailureDetail) {
  return (
    isLocalCategory(detail.category) &&
    (!detail.assertion || detail.category === "assertion") &&
    !detail.browserError &&
    !detail.missingOutcome &&
    !detail.step &&
    !detail.control &&
    !detail.measurement &&
    !detail.viewport &&
    !detail.visual &&
    !detail.stepIndex &&
    !detail.locator
  )
}
export const CaseResult = Schema.Union([
  Schema.Literal(true),
  FailureDetail.check(Schema.makeFilter(localFailure)),
])
export type CaseResult = typeof CaseResult.Type

const decodeDetail = Schema.decodeUnknownOption(FailureDetail, { onExcessProperty: "error" })
export function browserFailure(
  step: BrowserStep,
  error?: unknown,
  stepIndex?: number,
): FailureDetail {
  const parsed = error instanceof BrowserFailure ? decodeDetail(error.detail) : undefined
  const detail = parsed?._tag === "Some" ? parsed.value : undefined
  const locator = "control" in step && "locator" in step.control ? step.control.locator : undefined
  return {
    category: detail?.category ?? "browser",
    ...(detail?.browserError && { browserError: detail.browserError }),
    step: step.op,
    ...(stepIndex !== undefined && { stepIndex }),
    ...(locator && { locator: "selector" in locator ? "selector" : "role" }),
    ...("control" in step && { control: step.control.kind }),
    ...(detail?.measurement && { measurement: detail.measurement }),
    ...(detail?.viewport && { viewport: detail.viewport }),
    ...(detail?.visual && { visual: detail.visual }),
  }
}

const Source = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.[cm]?[jt]sx?$/),
)
const isSource = Schema.is(Source)
const isLayer = Schema.is(Schema.Literals(testLayers))

function source(ref: TestRef) {
  return isSource(ref.file) ? ref.file : "lapel.tests.ts"
}

function rerun(
  { id, layer, installation }: Pick<TestRef, "id" | "layer" | "installation">,
  target: TargetName,
) {
  if (!isTargetName(target) || !id.split("/").every(validId) || !isLayer(layer))
    throw new Error("Invalid test registration")
  return `bun lapel test --target ${target} --id ${id} --layer ${layer}${installation ? " --offline" : ""} --json`
}

export const CaseFailure = Schema.Struct({
  ...FailureDetail.fields,
  case: Schema.Int.check(Schema.isGreaterThan(0)),
  file: Source,
  rerun: Schema.String.check(
    Schema.makeFilter((value) => {
      const match =
        /^bun lapel test --target (\w+) --id ([\w/-]+) --layer (\w+)( --offline)? --json$/.exec(
          value,
        )
      return (
        !!match &&
        isTargetName(match[1]) &&
        !!match[2]?.split("/").every(validId) &&
        isLayer(match[3]) &&
        (!match[4] || (match[1] === "chrome" && match[3] === "browser"))
      )
    }),
  ),
}).check(
  Schema.makeFilter(
    ({
      step,
      stepIndex,
      browserError,
      locator,
      control,
      measurement,
      category,
      assertion,
      viewport,
      visual,
      missingOutcome,
    }) => {
      if (browserError && (category !== "browser" || visual || viewport || measurement))
        return false
      if ((visual || viewport) && (!control || !stepIndex)) return false
      if (
        visual &&
        (!visual.persisted || visual.baselineSha256 || !/^failure-[a-f0-9]{32}$/.test(visual.id))
      )
        return false
      if (missingOutcome && (category !== "assertion" || assertion || step)) return false
      if (assertion && (category !== "assertion" || step)) return false
      if ((stepIndex && !step) || (locator && !control)) return false
      if (
        control &&
        !(step === "popup.control"
          ? Schema.is(PopupControlKind)(control)
          : step === "newTab.control"
            ? Schema.is(TabControlKind)(control)
            : step === "page.control" && Schema.is(PageControlKind)(control))
      )
        return false
      if (category === "duplicate-screenshot" || category === "screenshot-limit")
        return (
          !visual &&
          !measurement &&
          !!stepIndex &&
          (control === "screenshot" || control === "expectScreenshot")
        )
      if (!measurement) return true
      if (category !== "mismatch") return false
      if (measurement.kind === "lines")
        return control === "expectSingleLine" && measurement.expected === 1
      return measurement.kind === "scrollWidth"
        ? control === "expectNoOverflow"
        : control === "expectSize" || control === "expectMinTarget" || control === "expectBox"
    },
  ),
)
export type CaseFailure = typeof CaseFailure.Type

export function caseFailures(
  results: readonly CaseResult[],
  refs: readonly TestRef[],
  target: TargetName,
): readonly CaseFailure[] {
  return results.flatMap((result, index) => {
    if (result === true) return []
    const ref = refs[index]
    if (!ref) throw new Error("Missing test registration")
    const file = source(ref)
    const { line, ...detail } = result
    return [
      {
        ...detail,
        ...(line && file === ref.file && { line }),
        case: index + 1,
        file,
        rerun: rerun(ref, target),
      },
    ]
  })
}

// Runner messages are untrusted, including the strings in a well-formed diagnostic.
export function validFailures(receipt: TestReceipt, refs: readonly TestRef[], target: TargetName) {
  const { failedCases, failures, scenarios } = receipt
  if (!failures) return true
  return (
    failures.length === failedCases.length &&
    failures.every((failure, i) => {
      const index = failure.case - 1
      const ref = refs[index]
      const scenario = scenarios?.[index]
      if (
        failure.browserError &&
        (target !== "chrome" || (scenario && scenario.status !== "failed"))
      )
        return false
      if (
        !scenario &&
        ref?.layer !== "toolbar" &&
        ref?.layer !== "chrome" &&
        !localFailure(failure)
      )
        return false
      if (
        (failure.visual || failure.viewport) &&
        (!ref?.installation || scenario?.status !== "failed")
      )
        return false
      if (
        failure.missingOutcome &&
        (!ref?.installation ||
          scenario?.failedStep !== "assertion" ||
          ![ref.id, ...(ref.covers ?? [])].includes(failure.missingOutcome))
      )
        return false
      if (failure.stepIndex) {
        if (!scenario) return false
        // A failed screenshot comparison still has an observation for that step.
        const offset = scenario.steps.at(-1)?.visual?.matched === false ? 0 : 1
        if (failure.stepIndex !== scenario.steps.length + offset) return false
      }
      return (
        ref !== undefined &&
        failure.case === failedCases[i] &&
        failure.file === source(ref) &&
        failure.rerun === rerun(ref, target) &&
        (!failure.step || failure.step === scenario?.failedStep)
      )
    })
  )
}

const decodeFailures = Schema.decodeUnknownOption(Schema.Array(CaseFailure), {
  onExcessProperty: "error",
})

// The lightweight dev client has a request, not the host's full catalog.
export function warmFailures(
  value: unknown,
  command: Pick<TestRef, "id" | "layer">,
  target: TargetName,
  failedCases: readonly number[],
) {
  const result = decodeFailures(value)
  if (
    result._tag === "None" ||
    result.value.length !== failedCases.length ||
    !result.value.every(
      (failure, i) =>
        localFailure(failure) &&
        failure.case === failedCases[i] &&
        failure.rerun === rerun(command, target),
    )
  )
    throw new Error("Invalid test failures")
  return result.value
}
