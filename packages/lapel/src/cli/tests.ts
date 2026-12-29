import { existsSync, mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Schema } from "effect"
import type { BrowserContext } from "playwright"
import { keyId } from "../chrome/storage-area.ts"
import type { TargetName } from "../target.ts"
import { BrowserOperation, BrowserStep, Refusal, Refused } from "../testing/protocol.ts"
import { ToolbarFixture, testLayers } from "../testing.ts"
import type { BrowserSession, Menus, StepObservation } from "./browser-driver.ts"
import {
  BrowserFailure,
  browserFailure,
  CaseFailure,
  CaseResult,
  caseFailures,
  type FailureDetail,
  SessionFailed,
  SessionProblem,
} from "./failure.ts"
import { installationResources, missingOutcome, validInstallation } from "./installed-proof.ts"
import { controlObserver } from "./journey.ts"
import { Observation, validObservation } from "./observations.ts"
import { extensionPages, isExpectation, validInput } from "./page-journey.ts"
import { Diagnostic, InstallationFailure, matchesId, TestRef } from "./protocol.ts"
import type { Catalog } from "./report.ts"
import { safariFixture } from "./safari/fixture.ts"
import { clipboard, runFixture } from "./test-chrome.ts"
import { collectVisuals } from "./visual.ts"

const Layer = Schema.Literals(testLayers)
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Refusing = Schema.Struct({ operation: BrowserOperation, reason: Refusal })
const ScenarioResult = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["passed", "blocked", "failed"]),
  failedStep: Schema.optionalKey(Schema.String),
  /** Why the scenario asked for something its browser or registration does not allow. */
  refusal: Schema.optionalKey(Refusing),
  code: Schema.optionalKey(InstallationFailure),
  /** Why the browser was not ready for the scenario, or did not come back after a restart. */
  session: Schema.optionalKey(SessionProblem),
  previousSha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  steps: Schema.Array(Observation),
})
export const TestReceipt = Schema.Struct({
  id: Schema.String,
  layer: Layer,
  revision: Schema.String,
  attempted: Count,
  passed: Count,
  failed: Count,
  failedCases: Schema.Array(Schema.Int.check(Schema.isGreaterThan(0))),
  failures: Schema.optionalKey(Schema.Array(CaseFailure)),
  stale: Schema.Boolean,
  scenarios: Schema.optionalKey(Schema.Array(ScenarioResult)),
  clipboard: Schema.optionalKey(Schema.Literals(["fixture", "system"])),
  clipboardAttempts: Schema.optionalKey(Schema.NullOr(Count)),
})
export type TestReceipt = typeof TestReceipt.Type

interface Selection {
  readonly nextDeadline?: () => number
  readonly nodes?: typeof Catalog.Type.nodes
  readonly group?: boolean
  readonly outdir?: string
  readonly session?: BrowserSession
  readonly menus?: Menus
  readonly target?: TargetName
  readonly tests?: readonly TestRef[]
  readonly entry: string
  readonly revision: string
  readonly layer: string
  readonly id: string
}

export function invalidCatalog() {
  return new Diagnostic({
    code: "InvalidTestCatalog",
    phase: "test",
    source: "lapel.tests.ts",
    message: "Could not load or finish the registered tests.",
    next: "Check the default array export, target selections, resource IDs, local source URLs and scoped Effects.",
  })
}

// Fresh imports on every invocation, including when the long-lived dev process
// runs a new fixture. Only the typed IPC result can enter the response.
const decodeRequest = Schema.decodeUnknownOption(Schema.Struct({ step: BrowserStep }), {
  onExcessProperty: "error",
})
const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ refusal: Refusing }), {
  onExcessProperty: "error",
})
async function catalog(
  entry: string,
  selection?: Selection,
  scenario?: {
    name: string
    installed: boolean
    timeout: number
    execute: (step: BrowserStep, active: () => boolean) => Promise<boolean>
    refuse: (refusal: typeof Refusing.Type) => void
  },
) {
  const path = resolve(dirname(entry), "lapel.tests.ts")
  if (!existsSync(path)) return []
  const messages: unknown[] = []
  const target = selection?.target ?? selection?.session?.target ?? "chrome"
  const args = selection?.tests
    ? ["--suite"]
    : [path, ...(selection ? [selection.id, selection.layer, target] : [])]
  let ready = false
  let pending: Promise<void> | undefined
  let invalid = false
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, "test-worker.ts"), ...args],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: scenario?.timeout ?? 30_000,
      killSignal: "SIGKILL",
      ipc(message, child) {
        if (selection?.tests && !ready && message === "ready") {
          ready = true
          const { entry, tests, revision, id, layer } = selection
          child.send({
            target,
            entry,
            tests,
            ...(selection.outdir && { outdir: selection.outdir }),
            revision,
            id,
            layer,
            ...(scenario && { name: scenario.name }),
          })
        } else if (scenario && ready && !Array.isArray(message) && message !== "stale") {
          const refused = decodeRefusal(message)
          if (refused._tag === "Some") return scenario.refuse(refused.value.refusal)
          const request = decodeRequest(message)
          // Never queue a second input while a previous effect may still be in flight.
          if (request._tag === "None" || pending || messages.length || invalid) {
            invalid = true
            child.kill()
            return
          }
          pending = scenario
            .execute(request.value.step, () => !invalid)
            .then((success) => {
              pending = undefined
              if (!invalid) child.send(success)
            })
            .catch(() => {
              invalid = true
              if (child.exitCode === null && child.signalCode === null) child.kill()
            })
        } else {
          if (pending) invalid = true
          messages.push(message)
        }
      },
    },
  )
  const code = await child.exited
  // A response after child exit is never an observation. A private profile
  // can close immediately. Shared Chrome steps have a separate driver limit.
  if (pending) {
    invalid = true
    if (scenario?.installed) throw invalidCatalog()
    await pending
  }
  if (code !== 0 || invalid || messages.length !== 1) {
    throw invalidCatalog()
  }
  if (messages[0] === "stale")
    throw new Diagnostic({
      code: "VerifyStale",
      phase: "test",
      message: "Test catalog or sources changed before execution.",
      next: "Inspect the current registrations and rerun against a stable revision.",
    })
  return messages[0]
}

export async function testRefs(entry: string): Promise<readonly TestRef[]> {
  return Schema.decodeUnknownSync(Schema.Array(TestRef))(await catalog(entry))
}

export function receipt(selection: Selection, results: readonly boolean[]): TestReceipt {
  if (!results.length) {
    throw new Diagnostic({
      code: "NoMatchingTests",
      phase: "test",
      message: "No registered tests match this resource and layer.",
      next: "Use inspect to list registered tests or add a case in lapel.tests.ts.",
    })
  }
  const { id, revision } = selection
  const layer = Schema.decodeUnknownSync(Layer)(selection.layer)
  const failedCases = results.flatMap((ok, index) => (ok ? [] : [index + 1]))
  return {
    id,
    layer,
    revision,
    attempted: results.length,
    passed: results.length - failedCases.length,
    failed: failedCases.length,
    failedCases,
    stale: false,
  }
}

const decodeResults = Schema.decodeUnknownOption(Schema.Array(CaseResult), {
  onExcessProperty: "error",
})

export function caseResults(message: unknown): readonly CaseResult[] {
  const decoded = decodeResults(message)
  if (decoded._tag === "None") throw invalidCatalog()
  return decoded.value
}

export function caseReceipt(
  selection: Selection,
  results: readonly CaseResult[],
  refs = selection.tests?.filter(
    (test) => test.id === selection.id && test.layer === selection.layer,
  ),
): TestReceipt {
  const group = receipt(
    selection,
    results.map((item) => item === true),
  )
  if (refs && refs.length !== results.length) throw invalidCatalog()
  if (!group.failed || !refs) return group
  const target = selection.target ?? selection.session?.target ?? "chrome"
  return { ...group, failures: caseFailures(results, refs, target) }
}

function observed(
  step: BrowserStep,
  result: Exclude<StepObservation, { mode: "blocked" }>,
  session: BrowserSession,
  installed: boolean,
  control: ReturnType<typeof controlObserver>,
  covers: boolean,
): typeof Observation.Type {
  const { op } = step
  const { mode, mechanism } = result
  const evidence = {
    op,
    mode,
    mechanism,
    ...(step.op === "page.expectAction" && { caller: step.script }),
    ...((step.op === "page.expectAction" || step.op === "popup.expectAction") && {
      reply: "error" in step ? ("failure" as const) : ("success" as const),
    }),
    ...((step.op === "popup.control" ||
      step.op === "page.control" ||
      step.op === "newTab.control") &&
      control(step)),
    ...("token" in step && step.op.startsWith("newTab.") && { tab: step.token }),
    ...((step.op === "popup.fault" || step.op === "newTab.fault") && { fault: step.action }),
    ...((step.op === "popup.click" || step.op === "newTab.click") &&
      step.command !== undefined && { resource: step.command }),
    ...(result.mode === "browser" && result.visual && { visual: result.visual }),
    ...(result.mode === "browser" && result.probe !== undefined && { probe: result.probe }),
    // Only a scenario that covers commands needs to compare what its own page shows.
    ...(covers &&
      (step.op === "popup.expectText" ||
        step.op === "newTab.expectText" ||
        step.op === "newTab.expectAttached" ||
        step.op === "newTab.expectAbsent") &&
      control.read(step)),
    ...(step.op === "page.expectText" &&
      result.mode === "browser" &&
      control.read(step, result.probe)),
    ...(result.mode === "browser" && result.cached !== undefined && { cached: result.cached }),
    ...(result.mode !== "fixture" && result.changed !== undefined && { changed: result.changed }),
    ...(result.mode !== "native" && result.closed && { closed: result.closed }),
  }
  if (!validObservation(session, evidence, installed))
    throw new Error("Unexpected driver observation")
  switch (step.op) {
    case "page.expectScript":
      return { ...evidence, resource: step.script }
    case "page.expectAction":
    case "popup.expectAction":
      return { ...evidence, resource: step.action }
    case "keyboard.press":
      return { ...evidence, resource: step.command }
    case "menu.choose":
      return { ...evidence, resource: step.menu }
    case "storage.expect":
    case "storage.expectFields":
      return { ...evidence, resource: keyId(step.area ?? "local", step.key) }
    case "popup.open":
      return { ...evidence, resource: step.popup }
    case "newTab.open":
    case "browser.restore":
      return { ...evidence, resource: step.newTab }
    default:
      return evidence
  }
}

async function runScenario(
  selection: Selection,
  session: BrowserSession,
  ref: TestRef,
): Promise<typeof ScenarioResult.Type & { readonly failure?: FailureDetail }> {
  const { needsNative } = await import("./browser-driver.ts")
  const { name, uses } = ref
  if (!name || !uses) throw invalidCatalog()
  const installed = !!ref.installation
  const deadline = selection.nextDeadline?.()
  const steps: (typeof Observation.Type)[] = []
  // WebDriver in Safari can install the build, but it cannot trigger an
  // extension action. Never grade its page commands as native input.
  const { target } = session
  if (target === "safari") return { name, status: "blocked", steps, failedStep: "native" }
  if ((target === "firefox" || needsNative(ref)) && !session.native)
    return { name, status: "blocked", steps, failedStep: "display" }
  let failedStep: string | undefined
  let blocked = false
  const detail: {
    previousSha256?: string
    failure?: FailureDetail
    refusal?: typeof Refusing.Type
    session?: SessionProblem
  } = {}
  const control = controlObserver()
  const pages = extensionPages()
  const resources = selection.nodes && installationResources(selection.nodes)
  // Without a resource catalog the browser itself reports a missing page.
  const absent = (id: string, type: string) =>
    selection.nodes?.every((node) => node.id !== id || node.type !== type)
  // A standard scenario proves its own target. A successful effect from a
  // different native input cannot stand in for it.
  function restriction(step: BrowserStep): Refusal | undefined {
    if (step.op === "keyboard.press" && step.command !== ref.id)
      return "A standard scenario presses only its target shortcut."
    if (step.op === "menu.choose" && step.menu !== ref.id)
      return "A standard scenario chooses only its target menu."
    if (installed) return
    if (step.op === "popup.open" && absent(step.popup, "Browser.Popup"))
      return "The extension has no popup with this id."
    if (step.op === "newTab.open" && absent(step.newTab, "Chrome.NewTab"))
      return "The extension has no new tab page with this id."
    if (
      (step.op === "page.open" || step.op === "page.navigate") &&
      (step.url !== undefined || step.responses !== undefined)
    )
      return "Only an installed scenario can set a fixture url or responses."
    if (
      step.op === "popup.click" ||
      step.op === "newTab.click" ||
      step.op === "popup.control" ||
      step.op === "newTab.control"
    ) {
      const named = "control" in step ? step.control : step
      if (!resources || !("command" in named) || named.command === undefined) return
      const at = {
        op: step.op,
        resource: named.command,
        ...("token" in step && { tab: step.token }),
      }
      if (!validInput(resources, ref, pages.of(at), at))
        return "This operation is not available at this point of the scenario."
    }
  }
  const timeout = () =>
    Math.min(installed ? 90_000 : 30_000, Math.floor((deadline ?? Infinity) - performance.now()))
  try {
    if (timeout() <= 0) throw invalidCatalog()
    await using driver = await session.scenario(ref, selection.nodes)
    const remaining = timeout()
    if (remaining <= 0) throw invalidCatalog()
    const result = await catalog(
      selection.entry,
      { ...selection, id: ref.id },
      {
        name,
        installed,
        timeout: remaining,
        async execute(step, active) {
          if (failedStep) return false
          const reason =
            restriction(step) ??
            (!uses.includes(step.op.split(".")[0] ?? "")
              ? "Declare this operation's service in uses."
              : steps.length >= 256
                ? "A scenario can record at most 256 operations."
                : undefined)
          if (reason) {
            failedStep = step.op
            detail.refusal = { operation: step.op, reason }
            return false
          }
          // Keep the outstanding operation for a child that dies mid-step.
          // A late response during profile disposal cannot earn evidence.
          failedStep = step.op
          try {
            const result = await driver.step(step)
            if (!active()) return false
            if (result.mode === "blocked") {
              blocked = true
              return false
            }
            const observation = observed(
              step,
              result,
              session,
              installed,
              control,
              !installed && !!ref.covers?.length,
            )
            steps.push(observation)
            pages.after(observation)
            if (observation.visual?.matched === false) {
              // Retain the verified pixel counts without granting proof to a failed step.
              detail.failure = {
                ...browserFailure(step, undefined, steps.length),
                category: "mismatch",
              }
              return false
            }
            if (step.op === "extension.installPrevious" && ref.installation?.previous)
              detail.previousSha256 = ref.installation.previous.sha256
            failedStep = undefined
            return true
          } catch (error) {
            if (error instanceof Refused)
              detail.refusal = { operation: step.op, reason: error.reason }
            if (error instanceof SessionFailed) detail.session = error.problem
            detail.failure = browserFailure(step, error, steps.length + 1)
            return false
          }
        },
        refuse(refusal) {
          detail.refusal ??= refusal
        },
      },
    )
    const results = caseResults(result)
    const [outcome] = results
    if (!outcome || results.length !== 1) throw invalidCatalog()
    if (outcome !== true)
      detail.failure = detail.failure
        ? { ...detail.failure, ...(outcome.line && { line: outcome.line }) }
        : outcome
    if (blocked && failedStep) return { name, status: "blocked", steps, failedStep, ...detail }
    if (outcome !== true || failedStep)
      return { name, status: "failed", steps, failedStep: failedStep ?? "effect", ...detail }
    if (installed) {
      const scenario = { name, status: "passed", steps, ...detail } as const
      if (resources && validInstallation(scenario, ref, resources)) return scenario
      const missing = resources && missingOutcome(scenario, ref, resources)
      return {
        ...scenario,
        status: "failed",
        failedStep: "assertion",
        ...(missing && { failure: { category: "assertion", missingOutcome: missing } as const }),
      }
    }
    const trigger = steps.findIndex(
      (step) =>
        step.resource === ref.id &&
        (step.op === "keyboard.press" ||
          step.op === "menu.choose" ||
          step.op === "popup.open" ||
          step.op === "newTab.open"),
    )
    const asserted = steps.some((step, i) => i > trigger && isExpectation(step))
    if (trigger === -1 || !asserted)
      return { name, status: "failed", steps, failedStep: trigger === -1 ? "trigger" : "assertion" }
    return { name, status: "passed", steps }
  } catch (error) {
    if (error instanceof BrowserFailure && error.detail.browserError) detail.failure = error.detail
    if (error instanceof SessionFailed) detail.session = error.problem
    // Only closing the browser shows that an answer was never needed.
    if (error instanceof Refused) {
      failedStep = "newTab.dialog"
      detail.refusal = { operation: "newTab.dialog", reason: error.reason }
    }
    if (error instanceof Diagnostic) {
      const { code } = error.fields
      // Discovery already succeeded. A child that exited or timed out during
      // this case cannot invalidate the results of an independent scenario.
      if (code === "InvalidTestCatalog")
        return {
          name,
          status: "failed",
          steps: [...steps],
          failedStep: failedStep ?? "effect",
          ...detail,
        }
      if (!installed || steps.length || !Schema.is(InstallationFailure)(code)) throw error
      const status = code === "LAPEL_INSTALLATION_OFFLINE" ? "blocked" : "failed"
      return { name, steps, status, failedStep: "session", code }
    }
    return {
      name,
      status: "failed",
      steps: [...steps],
      failedStep: failedStep ?? "session",
      ...detail,
    }
  }
}

async function browserTests(selection: Selection): Promise<TestReceipt> {
  const { entry, id, tests, session, menus = [], target = "chrome" } = selection
  // Verification groups receipts by the registration owner. A focused CLI
  // request can also address an operation that this scenario covers.
  const refs = tests?.filter(
    (ref) => ref.layer === "browser" && (ref.id === id || (!selection.group && matchesId(ref, id))),
  )
  if (!refs?.length) return receipt(selection, [])
  if (session) {
    const scenarios: (typeof ScenarioResult.Type)[] = []
    const results: CaseResult[] = []
    for (const ref of refs) {
      const { failure, ...scenario } = await runScenario(selection, session, ref)
      scenarios.push(scenario)
      if (scenario.status === "passed") results.push(true)
      else if (scenario.status === "blocked") results.push({ category: "blocked" })
      else
        results.push(
          failure ?? {
            category: scenario.failedStep === "assertion" ? "assertion" : "browser",
          },
        )
    }
    const group = { ...caseReceipt(selection, results, refs), scenarios }
    collectVisuals([group])
    return group
  }
  // The standalone browser layer must not reuse or instrument a dev session.
  using tmp = mkdtempDisposableSync(join(tmpdir(), "lapel-test-"))
  const bundle = join(tmp.path, "bundle")
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "lapel.ts"),
      "build",
      entry,
      "--target",
      target,
      "--outdir",
      bundle,
    ],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 30_000,
    },
  )
  if ((await child.exited) !== 0)
    throw new Diagnostic({
      code: "BrowserTestBuild",
      phase: "build",
      message: "Could not prepare the test extension.",
      next: "Run lapel build to inspect the production build.",
    })
  const { openBrowser, needsNative } = await import("./browser-driver.ts")
  await using browser = await openBrowser(target, bundle, refs.some(needsNative), menus, refs)
  // Finish the scenario before disposing its browser and unpacked bundle.
  return await browserTests({ ...selection, session: browser })
}

export async function runTests(selection: Selection): Promise<TestReceipt> {
  const { entry, id, layer, revision, session } = selection
  if (session && selection.target && selection.target !== session.target) throw invalidCatalog()
  if (
    selection.tests &&
    !selection.tests.some((test) => matchesId(test, id) && test.layer === layer)
  )
    return receipt(selection, [])
  if (layer === "browser") return browserTests(selection)
  if (layer === "chrome" || layer === "toolbar") {
    if (session) return runFixtures(selection, (fixture) => session.runFixture(fixture, null))
    if (selection.target === "safari") return safariFixture()
    const { requestChrome } = await import("./dev/client.ts")
    return requestChrome(entry, revision, id, selection.target, layer)
  }
  return caseReceipt(selection, caseResults(await catalog(entry, selection)))
}

export async function runChrome({
  layer = "chrome",
  entry,
  revision,
  id,
  context,
  extensionId,
  dev = false,
}: Omit<Selection, "layer"> & {
  context: BrowserContext
  layer?: "toolbar" | "chrome"
  extensionId: string
  dev?: boolean
}): Promise<TestReceipt> {
  return runFixtures({ entry, revision, id, layer }, (fixture) =>
    runFixture(context, extensionId, fixture, dev ? revision : null),
  )
}

export async function runFixtures(
  selection: Selection,
  run: (fixture: typeof ToolbarFixture.Type) => ReturnType<BrowserSession["runFixture"]>,
): Promise<TestReceipt> {
  const { entry } = selection
  const fixtures = Schema.decodeUnknownSync(Schema.Array(ToolbarFixture))(
    await catalog(entry, selection),
  )
  let stale = false
  let clipboardAttempts: number | null = 0
  const outcomes: CaseResult[] = []
  for (const fixture of fixtures) {
    try {
      const result = await run(fixture)
      stale ||= result.stale
      if (clipboardAttempts !== null) clipboardAttempts += result.attempts
      outcomes.push(
        result.browserError
          ? { category: "browser", browserError: result.browserError }
          : result.passed
            ? true
            : { category: "fixture" },
      )
    } catch (error) {
      if (error instanceof Diagnostic) throw error
      clipboardAttempts = null
      outcomes.push(
        error instanceof BrowserFailure && error.detail.browserError
          ? error.detail
          : { category: "fixture" },
      )
    }
  }
  return {
    ...caseReceipt(selection, outcomes),
    stale,
    clipboard,
    clipboardAttempts,
  }
}
