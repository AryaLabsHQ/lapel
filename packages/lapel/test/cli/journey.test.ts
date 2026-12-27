import { expect, test } from "bun:test"
import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { type Baseline, impact } from "../../src/cli/check.ts"
import { controlObserver } from "../../src/cli/journey.ts"
import {
  cdp,
  fixture,
  type Observation,
  playwright,
  validObservation,
} from "../../src/cli/observations.ts"
import { assess, requirements } from "../../src/cli/proof.ts"
import type { TestRef } from "../../src/cli/protocol.ts"
import { decodeRunnerReply, type RunnerJob } from "../../src/cli/runner-protocol.ts"
import { receipt } from "../../src/cli/tests.ts"
import { schemaVersion } from "../../src/cli/version.ts"
import type { Control } from "../../src/testing/controls.ts"
import { runScenario } from "../../src/testing/session.ts"
import { Commands, Status } from "../panel/state-popup.ts"
import { Panel } from "../panel/state-resources.ts"

type Step = typeof Observation.Type
const revision = "a".repeat(64)
const job: RunnerJob = {
  protocol: 1,
  id: crypto.randomUUID(),
  target: "chrome",
  revision,
  declarations: revision,
  inspectionSha256: revision,
  artifactSha256: revision,
  planSha256: revision,
  toolchain: { bun: Bun.version, lapelSha256: revision, lockfileSha256: null },
  selection: [0],
}
const browser = { target: "chrome", version: "161.0.1", native: false } as const
const automatic = { matches: ["https://example.test/*"], runAt: "document_idle" } as const
const save = "Panel/Save"
const pin = "Reader/Pin"
const nodes = [
  { id: "Panel", type: "Browser.Popup", uses: [{ id: save }, { id: Status.key }] },
  { id: save, type: "Browser.PopupCommand", uses: [] },
  { id: Status.key, type: "Browser.PopupCommand", uses: [] },
  { id: "Panel/Other", type: "Browser.PopupCommand", uses: [] },
  { id: "Reader", type: "Browser.ContentScript", automatic, uses: [{ id: pin }] },
  { id: pin, type: "Chrome.ContentCommand", uses: [] },
  { id: "Worker/Write", type: "Chrome.WorkerAction", from: ["Panel"], uses: [] },
].map((node) => ({ ...node, permissions: [] }))
const panel = {
  id: "Panel",
  layer: "browser",
  name: "Save",
  file: "lapel.tests.ts",
  targets: ["chrome"],
  installation: { network: "offline", origins: ["https://example.test"] },
  uses: ["page", "popup", "storage", "fixture", "extension"],
  covers: [save],
} as const satisfies TestRef
const overlay = { ...panel, id: "Reader", covers: [pin] }
const open = { op: "page.open", ...fixture } as const
const popup = { op: "popup.open", resource: panel.id, ...cdp } as const
const click = { op: "popup.control", control: "click", resource: save, ...cdp } as const
const storage = { op: "storage.expectRaw", changed: true, ...playwright } as const
const before = { op: "popup.control", control: "expectText", probe: 1, state: 1, ...cdp } as const
const after = { ...before, state: 2 } as const
const visual = { id: "shot", persisted: true, bytes: 123, width: 10, height: 10, sha256: revision }
const screenshot = { op: "popup.control", control: "screenshot", ...cdp, visual } as const
const preview = { op: "popup.control", control: "preview", ...cdp } as const
const end = { ...preview, control: "endPreview" } as const

function decode(ref: TestRef, steps: readonly Step[], failedStep?: string) {
  const scenario = {
    name: ref.name,
    steps,
    ...(ref.installation?.previous && { previousSha256: ref.installation.previous.sha256 }),
    ...(failedStep ? { status: "failed", failedStep } : { status: "passed" }),
  }
  return decodeRunnerReply(
    {
      job,
      platform: "linux",
      status: "executed",
      browser,
      receipts: [
        {
          ...receipt({ ...ref, entry: "extension.ts", revision }, [!failedStep]),
          scenarios: [scenario],
        },
      ],
    },
    job,
    [ref],
    nodes,
  )
}

function reject(ref: TestRef, ...steps: Step[]) {
  expect(() => decode(ref, steps)).toThrow(/^Invalid verification runner message$/)
}

test("a registered query needs its own named refresh, independent of a save that invalidates it", async () => {
  const registration = BrowserTest.scenario("Save", {
    target: Panel,
    covers: [Commands.Save, Status],
    installation: panel.installation,
    uses: { page: BrowserTest.Page, popup: BrowserTest.Popup },
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        yield* page.open({ url: "https://example.test/", html: "<main>Counter</main>" })
        yield* popup.open(Panel)
        const counter = popup.locator("p")
        yield* counter.expectText("Success 1")
        yield* popup.button("Save").click({ command: Commands.Save })
        yield* counter.expectText("Success 2")
        yield* popup.button("Refresh").press("Enter", { command: Status })
        yield* counter.expectText("Success 3")
      }),
  })
  const steps: Step[] = []
  const observe = controlObserver()
  // Exercise the public API and the evidence projection with successful driver responses.
  await Effect.runPromise(
    runScenario(registration, (step) =>
      Effect.sync(() => {
        if (step.op === "page.open") steps.push(open)
        else if (step.op === "popup.open") steps.push(popup)
        else if (step.op === "popup.control") steps.push({ ...cdp, op: step.op, ...observe(step) })
        else throw new Error("Unexpected step")
      }),
    ),
  )
  expect(registration.covers).toEqual([save, "Panel/Status"])
  const ref = { ...panel, ...registration }
  expect(decode(ref, steps).status).toBe("executed")
  reject(ref, ...steps.slice(0, -2))
  reject(ref, ...steps.slice(0, -1))
})

test("exact rendered changes use opaque case-local identities, never values or selectors", () => {
  const observe = controlObserver()
  const locator = { role: "button", name: "PRIVATE button" }
  const control = (control: Control) => ({
    ...cdp,
    op: "popup.control" as const,
    ...observe({ op: "popup.control", control }),
  })
  const initial = control({ kind: "expectText", locator, text: "PRIVATE old" })
  const press = control({ kind: "press", locator, command: save, key: "Enter" })
  const next = control({ kind: "expectText", locator, text: "PRIVATE new" })
  const other = control({
    kind: "expectText",
    locator: { selector: "#PRIVATE" },
    text: "PRIVATE new",
  })
  const partial = control({ kind: "expectText", locator, text: "PRIVATE", contains: true })
  expect(initial).toEqual(before)
  expect(next).toEqual(after)
  expect(other).toMatchObject({ probe: 2, state: 1 })
  expect(press).toEqual({ ...click, control: "press" })
  const steps = [open, popup, initial, press, next]
  const reply = decode(panel, steps)
  if (reply.status !== "executed" || !reply.receipts[0]) throw new Error("Missing receipt")
  expect(JSON.stringify([reply, other, partial])).not.toContain("PRIVATE")
  const required = requirements(
    { nodes },
    { affected: { ids: ["Panel", save], actions: [], tests: [panel], permissions: [] } },
  )
  const record = reply.receipts[0]
  const grade = (stale: boolean) =>
    assess(required, [{ ...record, status: "passed", stale }], {
      directPopupCommands: [save],
      missingBrowser: [],
      unverifiedTriggers: [],
      unverifiedCommands: [save, "Panel/Other"],
    })
  expect(grade(false)).toMatchObject({
    status: "passed",
    diagnostics: [{ code: "VerifyUnverifiedCommands", related: ["Panel/Other"] }],
    evidence: [
      { id: "Panel", status: "passed" },
      {
        id: save,
        required: "popup.command",
        trigger: "popup.control",
        input: "press",
        outcome: "popup.control",
        assertion: "expectText",
        grade: "browser-triggered",
      },
    ],
  })
  expect(grade(true).status).toBe("stale")
  for (const invalid of [
    initial,
    other,
    partial,
    { ...next, state: 3 },
    { ...next, control: "expectValue" as const },
  ])
    reject(panel, open, popup, initial, press, invalid)
  reject(panel, open, popup, press, initial, next)
})

test("observing a pending worker request preserves a journey but earns no credit by itself", () => {
  const service = { op: "fixture.service", ...fixture } as const
  const pending = { op: "fixture.expectPending", ...playwright } as const
  const start = [service, open, popup, before]
  expect(decode(panel, [...start, click, pending, after]).status).toBe("executed")
  expect(decode(panel, [...start, pending, click, after]).status).toBe("executed")
  expect(decode(panel, [...start, click, pending, storage]).status).toBe("executed")
  reject(panel, ...start, click, pending)
  reject(panel, ...start, click, pending, service, after, storage)
})

test("an explicit toolbar close separates later storage writes from the click", () => {
  const close = { op: "popup.close", ...cdp } as const
  const start = [open, popup, before, click]
  expect(decode(panel, [...start, storage, close]).status).toBe("executed")
  reject(panel, ...start, close, storage)
  reject(panel, ...start, close, popup, after)
})

test("an intervening input, fixture or direct RPC cannot supply the change", () => {
  const direct = {
    op: "popup.expectAction",
    resource: "Worker/Write",
    reply: "success",
    ...cdp,
  } as const
  for (const interrupt of [
    direct,
    { op: "popup.click", ...fixture },
    { op: "popup.control", control: "fill", ...cdp },
    { op: "popup.control", control: "click", ...cdp },
    { op: "page.fetch", ...fixture },
    { op: "fixture.service", ...fixture },
    { op: "storage.seed", ...fixture },
  ] as const) {
    reject(panel, open, popup, before, click, interrupt, after, storage)
    reject(panel, open, popup, before, interrupt, click, after)
  }
  expect(decode(panel, [open, popup, direct, click, storage]).status).toBe("executed")
  expect(decode(panel, [open, popup, before, click, screenshot, after]).status).toBe("executed")
  reject(panel, open, popup, before, click, screenshot)
  reject(panel, open, popup, before, click, { ...storage, changed: false })
  reject(panel, open, popup, before, click, { ...storage, resource: "PRIVATE" })
  reject(panel, open, popup, before, { ...click, ...fixture }, storage)
  reject(panel, open, popup, before, { ...click, control: "hover" }, storage)
  reject(panel, open, popup, before, { ...click, resource: "Worker/Write" }, storage)
  reject({ ...panel, covers: [] }, open, popup, before, click, storage)
  reject(
    { ...panel, covers: ["Panel/Other"] },
    open,
    popup,
    before,
    { ...click, resource: "Panel/Other" },
    storage,
  )
  reject({ ...panel, covers: ["Worker/Write", save] }, open, popup, click, storage)
  reject(panel, open, popup, before, preview, click, storage, end)
  reject(panel, open, popup, before, click, preview, end, storage)
  const previous = {
    ...panel,
    installation: { ...panel.installation, previous: { sha256: revision } },
  }
  reject(
    previous,
    { op: "extension.installPrevious", ...cdp },
    open,
    popup,
    click,
    storage,
    { op: "popup.close", ...cdp },
    { op: "extension.upgrade", ...cdp },
    { op: "extension.expectSameId", ...cdp },
    open,
    popup,
    before,
  )
})

test("overlay commands require an observed script and its own shadow input in the current document", () => {
  const script = { op: "page.expectScript", resource: "Reader", ...cdp } as const
  const input = { ...click, op: "page.control", overlay: true, resource: pin } as const
  const visible = {
    ...before,
    op: "page.control",
    overlay: true,
    control: "expectVisible",
  } as const
  const absent = { ...visible, control: "expectAbsent", state: 2 } as const
  expect(decode(overlay, [open, script, visible, input, absent]).status).toBe("executed")
  expect(decode(overlay, [open, script, input, storage]).status).toBe("executed")
  reject(overlay, open, script, input, { op: "page.history", ...fixture }, storage)
  reject(overlay, open, script, { op: "page.navigate", ...fixture }, input, storage)
  reject(overlay, open, script, visible, input, { ...absent, state: 1 })
  reject(overlay, open, script, visible, input, { ...visible, state: 2 })
  reject(overlay, open, input, storage)
  reject(overlay, open, script, { ...click, op: "page.control", resource: pin }, storage)
  reject(overlay, open, script, { ...input, resource: save }, storage)
})

test("visual results must match their operation and a mismatch ends a failed case", () => {
  const mismatch = {
    ...screenshot,
    control: "expectScreenshot",
    visual: {
      ...visual,
      baselineSha256: revision,
      baselineWidth: 10,
      baselineHeight: 10,
      matched: false,
      threshold: 0,
      diffPixels: 1,
      maxDiffPixels: 0,
    },
  } as const
  const prefix = [open, popup, before, click, after]
  expect(decode(panel, [...prefix, mismatch], "popup.control").status).toBe("executed")
  reject(panel, ...prefix, mismatch)
  expect(() => decode(panel, [...prefix, mismatch, after], "popup.control")).toThrow()
  reject(panel, ...prefix, { ...click, visual })
  reject(panel, ...prefix, { ...screenshot, control: "expectScreenshot" })
  reject(panel, ...prefix, { op: "popup.control", ...cdp, control: "screenshot" })
  reject(panel, ...prefix, { ...screenshot, control: "drag" })
  const pageCapture = { ...screenshot, op: "page.control", ...playwright } as const
  expect(validObservation(browser, pageCapture, true)).toBe(true)
  expect(validObservation(browser, { ...pageCapture, ...cdp }, true)).toBe(false)
  expect(validObservation(browser, { ...screenshot, ...playwright }, true)).toBe(false)
  expect(validObservation(browser, before, false)).toBe(false)
  expect(validObservation(browser, { ...storage, control: "expectText" }, true)).toBe(false)
  expect(validObservation(browser, { ...screenshot, overlay: true }, true)).toBe(false)
})

test("check selects the installed group for an edited covered operation without covering siblings", () => {
  const baseline: Baseline = {
    version: schemaVersion,
    target: "chrome",
    revision,
    files: { "save.ts": "old" },
    importers: {},
    nodes: nodes.map(({ uses, ...node }) => ({
      ...node,
      uses: uses.map(({ id }) => id),
      ...(node.id === save && { implementation: "save.ts" }),
    })),
    tests: [panel],
    permissions: [],
  }
  const changed = impact(baseline, { ...baseline, files: { "save.ts": "new" } }, "extension.ts")
  expect(changed.affected.tests).toEqual([panel])
  expect(changed.coverage).toMatchObject({ missingChrome: [], unverifiedCommands: [save] })
  expect(impact(null, baseline, "extension.ts").coverage).toMatchObject({
    missingChrome: ["Panel/Other", "Panel/Status"],
  })
})

test("an installed case owned by another resource can prove a command and its popup", () => {
  const ref = { ...overlay, covers: [save] }
  const script = { op: "page.expectScript", resource: "Reader", ...cdp } as const
  for (const op of ["storage.expectAbsent", "storage.expectAll"] as const) {
    const steps = [open, script, storage, popup, click]
    reject(ref, ...steps, { op, ...playwright, changed: false })
    const reply = decode(ref, [...steps, { op, ...playwright, changed: true }])
    if (reply.status !== "executed" || !reply.receipts[0]) throw new Error("Missing receipt")
    const required = requirements(
      { nodes },
      { affected: { ids: ["Panel"], tests: [ref], actions: [], permissions: [] } },
    )
    const result = assess(required, [{ ...reply.receipts[0], status: "passed" }], {
      directPopupCommands: [],
      missingBrowser: [],
      unverifiedTriggers: [],
    })
    expect(result).toMatchObject({
      status: "passed",
      evidence: [
        { id: "Panel", required: "popup.open", outcome: op },
        { id: save, required: "popup.command", outcome: op },
      ],
    })
  }
})
