import { expect, test } from "bun:test"
import { join } from "node:path"
import { Effect, Schema, Stream } from "effect"
import { Action } from "../../src/index.ts"
import * as Browser from "../../src/browser/index.ts"
import * as Chrome from "../../src/chrome/index.ts"
import type { Inspection, VerificationPlan } from "../../src/cli/change-select.ts"
import { strictCoverage } from "../../src/cli/command-proof.ts"
import { validObservation } from "../../src/cli/observations.ts"
import { automaticOverlayJourney } from "../../src/cli/page-journey.ts"
import { assess, type GradedReceipt, type Scenario } from "../../src/cli/proof.ts"
import { Diagnostic, type TestRef, validateResources } from "../../src/cli/protocol.ts"
import { explainGaps, unverified } from "../../src/cli/verify-report.ts"
import { BrowserTest } from "../../src/testing.ts"

type Step = Scenario["steps"][number]
type Node = Inspection["nodes"][number]

const browser = { mode: "browser", mechanism: "playwright" } as const
const fixture = { mode: "fixture", mechanism: "fixture" } as const
const x11 = { mode: "native", mechanism: "x11" } as const

const page = { op: "page.open", ...fixture } as const
const navigate = { op: "page.navigate", ...fixture } as const
const open = { op: "popup.open", resource: "Panel", ...browser } as const
const close = { op: "popup.close", ...browser } as const
const click = { op: "popup.click", resource: "Panel/Save", ...browser } as const
const plain = { op: "popup.click", ...fixture } as const
const seed = { op: "storage.seed", ...fixture } as const
const stored = (changed?: boolean): Step => ({
  op: "storage.expect",
  resource: "Store/key",
  ...browser,
  ...(changed !== undefined && { changed }),
})
const copied = (changed?: boolean): Step => ({
  op: "clipboard.expectText",
  ...x11,
  ...(changed !== undefined && { changed }),
})
const settings = (changed: boolean): Step => ({
  op: "popup.expectShortcutSettings",
  ...browser,
  changed,
})
const text = (state: number, probe = 1): Step => ({
  op: "popup.expectText",
  ...browser,
  probe,
  state,
})
const contains = { op: "popup.expectText", ...browser } as const
const attached = (probe = 1): Step => ({ op: "page.expectAttached", ...browser, probe })
const absent = (probe = 1): Step => ({ op: "page.expectAbsent", ...browser, probe })
const tabOpen = (tab = 1): Step => ({ op: "newTab.open", resource: "NewTab", tab, ...browser })
const tabClick = (tab = 1): Step => ({
  op: "newTab.click",
  resource: "NewTab/Pin",
  tab,
  ...browser,
})
const tabText = (state: number, tab = 1): Step => ({
  op: "newTab.expectText",
  ...browser,
  probe: 1,
  state,
  tab,
})
const tabLeave = (op: "newTab.close" | "newTab.leave" | "newTab.reload", tab = 1): Step => ({
  op,
  tab,
  ...browser,
})

const node = (id: string, type: string, extra: Partial<Node> = {}): Node => ({
  id,
  type,
  permissions: [],
  uses: [],
  ...extra,
})
const use = (id: string, host?: string, transport = "local") => ({
  id,
  transport,
  ...(host && { host }),
})
const nodes: Node[] = [
  node("Panel", "Browser.Popup", {
    uses: [use("Panel/Save", "popup"), use("Panel/Load", "popup")],
  }),
  node("Panel/Save", "Browser.PopupCommand", { uses: [use("Storage/key/write", "popup")] }),
  node("Panel/Load", "Browser.PopupCommand", { role: "automatic" }),
  node("Panel/Follow", "Browser.PopupCommand", { role: "subscription" }),
  node("Panel/Editor", "Browser.PopupCommand", { role: "service" }),
  node("NewTab", "Chrome.NewTab", { uses: [use("NewTab/Pin", "newtab")] }),
  node("NewTab/Pin", "Chrome.NewTabCommand"),
]

function covering(id: string, name = "case"): TestRef {
  const host = id.split("/")[0] ?? id
  return {
    id: host,
    name,
    layer: "browser",
    file: "lapel.tests.ts",
    uses: [host === "NewTab" ? "newTab" : "popup"],
    covers: id === host ? [] : [id],
  }
}

function receipt(
  tests: readonly TestRef[],
  cases: readonly (readonly Step[] | { status: "failed" | "blocked"; steps: readonly Step[] })[],
): GradedReceipt {
  const scenarios = cases.map((item, index): Scenario => {
    const name = tests[index]?.name ?? ""
    return "status" in item
      ? { name, failedStep: "effect", ...item }
      : { name, status: "passed", steps: item }
  })
  const failedCases = scenarios.flatMap(({ status }, index) =>
    status === "passed" ? [] : [index + 1],
  )
  return {
    id: tests[0]?.id ?? "",
    layer: "browser",
    revision: "current",
    attempted: cases.length,
    passed: cases.length - failedCases.length,
    failed: failedCases.length,
    failedCases,
    stale: false,
    scenarios,
    status: scenarios.some(({ status }) => status === "failed")
      ? "failed"
      : failedCases.length
        ? "blocked"
        : "passed",
  }
}

type Coverage = Partial<VerificationPlan["coverage"]>

function planned(
  ids: string[],
  tests: readonly TestRef[] = [],
  coverage: Coverage = {},
): VerificationPlan {
  return {
    revision: "current",
    target: "chrome",
    base: null,
    changed: [],
    resources: null,
    permissions: { added: [], removed: [], reasons: { before: null, after: {} } },
    hostPermissions: { added: [], removed: [], reasons: { before: null, after: {} } },
    affected: { ids, actions: [], tests: [...tests], permissions: [] },
    coverage: {
      unverifiedTriggers: [],
      missingBrowser: [],
      directPopupCommands: [],
      ...coverage,
    },
  }
}

function report(
  tests: readonly TestRef[],
  receipts: readonly GradedReceipt[],
  { strict = true, coverage = {} }: { strict?: boolean; coverage?: Coverage } = {},
) {
  const plan = planned([], tests, coverage)
  const result = assess([], receipts, plan.coverage, { nodes, tests, strict })
  return { ...result, plan }
}

// One command or automatic resource covered by one passing case.
const credit = (id: string, steps: readonly Step[]) => {
  const tests = [covering(id)]
  const key =
    id.includes("Load") || id.includes("Follow") ? "unverifiedAutomatic" : "unverifiedCommands"
  const { evidence, status } = report(tests, [receipt(tests, [steps])], {
    coverage: { [key]: [id] },
  })
  const found = evidence.find((item) => item.id === id)
  expect(status).toBe(found ? "passed" : "incomplete")
  return found
}

test.each<[string, Step[], string]>([
  ["a changed stored value", [page, open, click, stored(true)], "storage.expect"],
  ["a changed clipboard", [page, open, click, copied(true)], "clipboard.expectText"],
  ["newly opened settings", [page, open, click, settings(true)], "popup.expectShortcutSettings"],
  ["text that changed on one selector", [page, open, text(1), click, text(2)], "popup.expectText"],
  ["an element the page gained", [page, open, absent(), click, attached()], "page.expectAttached"],
  ["an element the page lost", [page, open, attached(), click, absent()], "page.expectAbsent"],
  // The popup closing after its click, by itself or not, leaves the web page as it was.
  [
    "other checks in between",
    [page, open, click, stored(false), contains, stored(true)],
    "storage.expect",
  ],
  [
    "a stored value found after closing",
    [page, open, click, close, stored(true)],
    "storage.expect",
  ],
  [
    "a stored value found after opening again",
    [page, open, click, close, open, text(1), stored(true)],
    "storage.expect",
  ],
  [
    "a click that closed the popup",
    [page, open, { ...click, closed: "same-task" }, open, stored(true)],
    "storage.expect",
  ],
  ["only the second click", [page, open, plain, click, stored(true)], "storage.expect"],
])("a named popup click earns credit through %s", (_, steps, outcome) => {
  expect(credit("Panel/Save", steps)).toMatchObject({
    status: "passed",
    required: "popup.command",
    trigger: "popup.click",
    grade: "browser-triggered",
    outcome,
  })
})

test.each<[string, Step[]]>([
  ["no name on the click", [page, open, plain, stored(true)]],
  ["another command's name", [page, open, { ...click, resource: "Panel/Load" }, stored(true)]],
  ["a named click with no popup open", [page, click, stored(true)]],
  ["a named click after the popup closed", [page, open, close, click, stored(true)]],
  ["a check that reports no change", [page, open, click, stored(false)]],
  ["a check whose driver never looked", [page, open, click, stored()]],
  ["a clipboard text that was already there", [page, open, click, copied(false)]],
  ["settings that were already open", [page, open, click, settings(false)]],
  ["the change before the click", [page, open, stored(true), click]],
  ["two equal checks after the click", [page, open, click, text(1), text(1)]],
  ["two different checks, both after the click", [page, open, click, text(1), text(2)]],
  ["the same text before and after", [page, open, text(1), click, text(1)]],
  ["different selectors before and after", [page, open, text(1, 1), click, text(2, 2)]],
  ["a page check before the popup opened", [page, absent(), open, click, attached()]],
  ["another click in between", [page, open, click, plain, stored(true)]],
  ["a page click in between", [page, open, click, { op: "page.click", ...browser }, stored(true)]],
  ["a key press in between", [page, open, click, { op: "page.press", ...browser }, stored(true)]],
  ["a navigation in between", [page, open, click, navigate, stored(true)]],
  [
    "a page reload in between",
    [page, open, click, { op: "page.reload", ...browser }, stored(true)],
  ],
  [
    "a step back in between",
    [page, open, click, { op: "page.back", ...browser, cached: true }, stored(true)],
  ],
  ["a seed in between", [page, open, click, seed, stored(true)]],
  [
    "a worker stop in between",
    [page, open, click, { op: "background.terminate", ...browser }, stored(true)],
  ],
  [
    "a restart in between",
    [page, open, click, { op: "browser.restart", ...browser }, stored(true)],
  ],
  ["a new tab in between", [page, open, click, close, tabOpen(), stored(true)]],
  [
    "a recovered write in between",
    [page, open, click, { op: "popup.fault", fault: "recover", ...fixture }, stored(true)],
  ],
  ["text on the popup opened again", [page, open, text(1), click, close, open, text(2)]],
  ["a clipboard check after closing", [page, open, click, close, copied(true)]],
])("no credit for %s", (_, steps) => {
  expect(credit("Panel/Save", steps)).toBeUndefined()
})

test("a new tab command needs its own tab's change", () => {
  const found = { required: "newTab.command", trigger: "newTab.click" }
  expect(credit("NewTab/Pin", [tabOpen(), tabText(1), tabClick(), tabText(2)])).toMatchObject(found)
  expect(credit("NewTab/Pin", [tabOpen(), tabClick(), stored(true)])).toMatchObject(found)
  for (const op of ["newTab.close", "newTab.leave", "newTab.reload"] as const)
    expect(credit("NewTab/Pin", [tabOpen(), tabClick(), tabLeave(op), stored(true)])).toMatchObject(
      found,
    )
  for (const steps of [
    // The second tab shows something else, but nothing says the click did that.
    [tabOpen(1), tabOpen(2), tabText(1, 1), tabClick(1), tabText(2, 2)],
    [tabOpen(1), tabOpen(2), tabText(1, 2), tabClick(1), tabText(2, 2)],
    [tabOpen(), tabClick(), { op: "newTab.fill", tab: 1, ...browser } as const, stored(true)],
    [tabOpen(), tabClick(), tabOpen(2), stored(true)],
    [tabClick(), stored(true)],
  ])
    expect(credit("NewTab/Pin", steps)).toBeUndefined()
})

test("a claim that no covering case makes earns nothing", () => {
  const steps = [page, open, click, stored(true)]
  const coverage = { unverifiedCommands: ["Panel/Save"] }
  const other = [covering("Panel/Load")]
  expect(report(other, [receipt(other, [steps])], { coverage }).status).toBe("incomplete")
  const tests = [covering("Panel/Save")]
  const passed = receipt(tests, [steps])
  expect(report(tests, [passed], { coverage }).status).toBe("passed")
  // A failed case, a stale run, a dropped case and a renamed one prove nothing.
  for (const forged of [
    receipt(tests, [{ status: "failed", steps }]),
    { ...passed, stale: true },
    { ...passed, attempted: 2, passed: 2 },
    { ...passed, scenarios: [{ name: "other", status: "passed" as const, steps }] },
  ])
    expect(report(tests, [forged], { coverage }).evidence).toEqual([])
})

test("work a page does by itself needs a value seen before any input", () => {
  const popup = { required: "popup.automatic", trigger: "popup.open", grade: "browser-triggered" }
  for (const id of ["Panel/Load", "Panel/Follow"]) {
    for (const steps of [
      [page, open, contains],
      [page, seed, open, text(1)],
      [page, open, stored(true)],
      [page, absent(), open, attached()],
    ])
      expect(credit(id, steps)).toMatchObject(popup)
    for (const steps of [
      [page, open],
      [page, open, attached()],
      [page, open, stored(false)],
      // The case wrote that value itself.
      [page, open, seed, stored(true)],
      [page, open, plain, text(1)],
      // Naming it on a click says nothing about what the page did by itself.
      [page, open, { ...click, resource: id }, text(1), stored(true)],
      [page, open, close, stored(false)],
    ])
      expect(credit(id, steps)).toBeUndefined()
  }
  expect(credit("Panel/Follow", [page, open, text(1)])).not.toHaveProperty("followed")
  for (const steps of [
    [page, seed, open, text(1), seed, text(2)],
    [page, open, text(1), text(1), seed, stored(true), text(2)],
  ])
    expect(credit("Panel/Follow", steps)).toMatchObject({ ...popup, followed: "storage.seed" })
  for (const steps of [
    [page, open, text(1), seed, text(1)],
    [page, open, text(1), close, seed, open, text(2)],
    [page, open, text(1, 1), seed, text(2, 2)],
  ])
    expect(credit("Panel/Follow", steps)).not.toHaveProperty("followed")
})

test("an overlay's subscription shows a value once its script runs, and better one that follows", () => {
  const script: Step = { op: "page.expectScript", resource: "Viewer", ...browser }
  const value = (state: number, probe = 1): Step => ({
    op: "page.control",
    control: "expectText",
    overlay: true,
    ...browser,
    probe,
    state,
  })
  const clicked: Step = { op: "page.control", control: "click", overlay: true, ...browser }
  const journey = (...steps: Step[]) => automaticOverlayJourney("Viewer/Settings", steps)
  expect(journey(page, script, value(1))).toMatchObject({ outcome: "page.control" })
  expect(journey(page, script, value(1))).not.toHaveProperty("followed")
  expect(journey(page, script, value(1), seed, value(2))).toMatchObject({
    trigger: "page.open",
    followed: "storage.seed",
  })
  for (const steps of [
    [page, script, value(1), seed, value(1)],
    [page, script, value(1, 1), seed, value(2, 2)],
    [page, script, value(1), seed, navigate, script, value(2)],
    [page, script, value(1), clicked, seed, value(2)],
  ])
    expect(journey(...steps)).not.toHaveProperty("followed")
  for (const steps of [
    [page, value(1)],
    [page, script, clicked, value(1)],
    [page, script, { ...value(1), overlay: undefined }],
    [page, script, { ...value(1), control: "expectVisible" }],
    [page, { ...script, resource: "Other" }, value(1)],
  ] as Step[][])
    expect(journey(...steps)).toBeUndefined()
})

const lifecycle = (id: string, key: string, steps: readonly Step[]) => {
  const tests = [covering(id)]
  return report(tests, [receipt(tests, [steps])], { coverage: { [key]: [id] } })
}

test.each<[string, string, Step[], "same-task" | "next-step" | undefined]>([
  ["Panel", "closed next", [page, open, click, close, stored(true)], "next-step"],
  ["Panel", "unnamed click", [page, open, plain, close, stored(true)], "next-step"],
  [
    "Panel",
    "closed itself",
    [page, open, { ...click, closed: "same-task" }, stored(true)],
    "same-task",
  ],
  ["Panel", "shown again", [page, open, text(1), click, close, open, text(2)], "next-step"],
  ["NewTab", "left", [tabOpen(), tabClick(), tabLeave("newTab.leave"), stored(true)], "next-step"],
  [
    "NewTab",
    "other tab",
    [tabOpen(), tabText(1), tabClick(), tabLeave("newTab.leave"), tabOpen(2), tabText(2, 2)],
    "next-step",
  ],
  [
    "NewTab",
    "reloaded",
    [tabOpen(), tabText(1), tabClick(), tabLeave("newTab.reload"), tabText(2)],
    "next-step",
  ],
  [
    "NewTab",
    "restarted",
    [tabOpen(), tabClick(), { op: "browser.restart", ...browser }, stored(true)],
    "next-step",
  ],
  ["Panel", "check before closing", [page, open, click, text(1), close, stored(true)], undefined],
  ["Panel", "nothing changed", [page, open, click, close, stored(false)], undefined],
  [
    "Panel",
    "text that was always there",
    [page, open, text(1), click, close, open, text(1)],
    undefined,
  ],
  ["Panel", "text never seen before", [page, open, click, close, open, text(1)], undefined],
  ["Panel", "seeded afterwards", [page, open, click, close, seed, stored(true)], undefined],
  [
    "NewTab",
    "another tab closed",
    [tabOpen(1), tabOpen(2), tabClick(1), tabLeave("newTab.close", 2), stored(true)],
    undefined,
  ],
])("%s survives leaving: %s", (id, _, steps, closed) => {
  const { evidence, status, diagnostics } = lifecycle(id, "unverifiedPersistence", steps)
  if (closed) {
    expect(status).toBe("passed")
    expect(evidence).toMatchObject([{ id, required: "lifecycle.persistence", closed }])
  } else {
    expect(status).toBe("incomplete")
    expect(diagnostics).toMatchObject([{ code: "VerifyLifecyclePersistence", related: [id] }])
  }
})

test("the strongest way of leaving wins across cases", () => {
  const tests = [covering("Panel", "next"), covering("Panel", "same")]
  const { evidence } = report(
    tests,
    [
      receipt(tests, [
        [page, open, click, close, stored(true)],
        [page, open, { ...click, closed: "same-task" }, stored(true)],
      ]),
    ],
    { coverage: { unverifiedPersistence: ["Panel"] } },
  )
  expect(evidence).toMatchObject([{ closed: "same-task", scenario: "same" }])
})

test("a refusal needs a confirmed write of the same page", () => {
  const steps = [page, open, fault("refuse"), click, fault("expect")]
  expect(lifecycle("Panel", "unverifiedRefusal", steps)).toMatchObject({
    status: "passed",
    evidence: [{ id: "Panel", required: "lifecycle.refusal", outcome: "popup.fault" }],
  })
  for (const steps of [
    [page, open, fault("refuse"), click, contains],
    [page, open, fault("expect")],
    [page, open, fault("refuse"), fault("recover"), fault("expect")],
  ])
    expect(lifecycle("Panel", "unverifiedRefusal", steps)).toMatchObject({
      status: "incomplete",
      diagnostics: [{ code: "VerifyLifecycleRefusal", related: ["Panel"] }],
    })
})

test("only strict verification turns gaps into an incomplete result", () => {
  const tests = [covering("Panel/Save")]
  const receipts = [receipt(tests, [[page, open, click]])]
  for (const coverage of [
    { unverifiedCommands: ["Panel/Save"] },
    { unverifiedAutomatic: ["Panel/Load"] },
    { unverifiedEntries: ["Page"] },
    { unverifiedActions: ["Background/Save"] },
    { unverifiedPersistence: ["Panel"] },
    { unverifiedRefusal: ["Panel"] },
  ]) {
    const relaxed = report(tests, receipts, { strict: false, coverage })
    const strict = report(tests, receipts, { coverage })
    expect(relaxed.status).toBe("passed")
    expect(strict.status).toBe("incomplete")
    expect(strict.diagnostics).toEqual(relaxed.diagnostics)
  }
})

test("strict coverage asks each target only for what its pages and drivers can do", () => {
  const plan = planned(nodes.map(({ id }) => id))
  const store = node("Storage/key/write", "Capability")
  const chrome = strictCoverage([...nodes, store], plan, "chrome")
  expect(chrome).toMatchObject({
    unverifiedCommands: ["NewTab/Pin", "Panel/Save"],
    unverifiedAutomatic: ["Panel/Follow", "Panel/Load"],
    unverifiedPersistence: ["Panel"],
    unverifiedRefusal: ["Panel"],
  })
  const firefox = strictCoverage([...nodes, store], plan, "firefox")
  expect(firefox.unverifiedPersistence).toEqual(["Panel"])
  expect(firefox).not.toHaveProperty("unverifiedRefusal")
  expect(strictCoverage(nodes, plan, "safari")).not.toHaveProperty("unverifiedPersistence")

  // A mount service is no command, but its page still writes. A worker's write is its own.
  const through = (uses: Node["uses"]) =>
    strictCoverage(
      [
        node("Tab", "Chrome.NewTab", { uses: [use("Tab/Editor", "newtab")] }),
        node("Tab/Editor", "Chrome.NewTabCommand", { role: "service", uses }),
        node("Worker/Save", "Chrome.WorkerAction", { uses: [use("Storage/key/write", "worker")] }),
      ],
      planned(["Tab", "Tab/Editor"]),
      "chrome",
    )
  const service = through([use("Storage/key/write", "newtab")])
  expect(service.unverifiedPersistence).toEqual(["Tab"])
  expect(service).not.toHaveProperty("unverifiedCommands")
  expect(service).not.toHaveProperty("unverifiedAutomatic")
  expect(through([use("Worker/Save", "worker", "rpc")])).not.toHaveProperty("unverifiedPersistence")
})

test("covers without an installation accepts only commands of the scenario's own page", () => {
  const check = (ref: TestRef) => validateResources(nodes, [ref], "chrome")
  for (const id of ["Panel/Save", "Panel/Load", "Panel/Follow", "NewTab/Pin"])
    expect(() => check(covering(id))).not.toThrow()
  for (const ref of [
    { ...covering("Panel/Save"), covers: ["NewTab/Pin"] },
    { ...covering("Panel/Save"), covers: ["Panel"] },
    { ...covering("Panel/Save"), covers: ["Panel/Missing"] },
    covering("Panel/Editor"),
  ]) {
    try {
      check(ref)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(Diagnostic)
      expect(error).toMatchObject({ fields: { code: "LAPEL_INSTALLATION_TARGET" } })
    }
  }
})

test("a driver reports a real named click, and only a page that closed itself says so", () => {
  const session = { target: "chrome", native: false } as const
  const cdp = { mode: "browser", mechanism: "cdp" } as const
  const named = { op: "popup.click", resource: "Panel/Save" } as const
  expect(validObservation(session, { ...named, ...cdp })).toBe(true)
  expect(validObservation(session, { ...named, ...fixture })).toBe(false)
  expect(validObservation(session, { ...named, ...cdp, closed: "same-task" })).toBe(true)
  expect(validObservation(session, { ...named, ...cdp, changed: true })).toBe(false)
  expect(validObservation(session, { op: "popup.close", ...cdp, closed: "same-task" })).toBe(false)
  expect(
    validObservation(
      { target: "firefox", native: true },
      { ...named, mode: "browser", mechanism: "webdriver", closed: "same-task" },
    ),
  ).toBe(false)
  // Without a reading of the settings before the click there is nothing to report.
  expect(validObservation(session, { op: "popup.expectShortcutSettings", ...cdp })).toBe(false)
})

type Outcome = readonly Step[] | { status: "failed" | "blocked"; steps: readonly Step[] }

function gaps(
  id: string,
  key: keyof Coverage,
  outcomes: readonly Outcome[],
  target: "chrome" | "firefox" = "chrome",
  skipped = 0,
) {
  const tests = [...outcomes, ...Array(skipped).keys()].map((_, index) =>
    covering(id, `case-${index + 1}`),
  )
  const ran = tests.slice(0, outcomes.length)
  const receipts = outcomes.length ? [receipt(ran, outcomes)] : []
  const { plan, evidence, diagnostics } = report(ran, receipts, { coverage: { [key]: [id] } })
  const found = explainGaps(unverified(plan, [], evidence, diagnostics, false), {
    entry: "/project/extension.ts",
    target,
    options: { base: undefined, plan: false, strict: true },
    plan: { ...plan, affected: { ...plan.affected, tests } },
    nodes,
    ran,
    receipts,
  })
  expect(found).toHaveLength(1)
  return found[0]
}

const commands = "unverifiedCommands"
const fault = (fault: "refuse" | "expect" | "recover"): Step => ({
  op: "popup.fault",
  fault,
  ...fixture,
})

test.each<[string, string, keyof Coverage, Step[], RegExp]>([
  [
    "no name",
    "Panel/Save",
    commands,
    [page, open, plain, stored(true)],
    /No click names .*Commands\.Save/,
  ],
  ["no check", "Panel/Save", commands, [page, open, click], /Nothing is checked right after/],
  [
    "no change stored",
    "Panel/Save",
    commands,
    [page, open, click, stored(false)],
    /no check after it saw a change/,
  ],
  [
    "no change shown",
    "Panel/Save",
    commands,
    [page, open, text(1), click, text(1)],
    /no check after it saw a change/,
  ],
  [
    "no check before",
    "Panel/Save",
    commands,
    [page, open, click, text(2)],
    /first checked after the click/,
  ],
  [
    "check before opening",
    "Panel/Save",
    commands,
    [page, absent(), open, click, attached()],
    /came before the page was opened/,
  ],
  [
    "contains",
    "Panel/Save",
    commands,
    [page, open, contains, click, contains],
    /contains can't be compared/,
  ],
  [
    "closed",
    "Panel/Save",
    commands,
    [page, open, text(1), { ...click, closed: "same-task" }, open, text(2)],
    /Only a changed stored value/,
  ],
  [
    "late check",
    "Panel/Load",
    "unverifiedAutomatic",
    [page, open, plain, text(1)],
    /between opening the page and the first input/,
  ],
  ["presence", "Panel/Load", "unverifiedAutomatic", [page, open, attached()], /read no value/],
  ["never left", "Panel", "unverifiedPersistence", [page, open, click, stored(true)], /never left/],
  [
    "left late",
    "Panel",
    "unverifiedPersistence",
    [page, open, click, text(1), close, stored(true)],
    /Another step came between/,
  ],
  [
    "nothing found",
    "Panel",
    "unverifiedPersistence",
    [page, open, click, close, stored(false)],
    /no later check saw the change/,
  ],
  [
    "unconfirmed",
    "Panel",
    "unverifiedRefusal",
    [page, open, fault("refuse"), click, text(1)],
    /no write was confirmed/,
  ],
])("a passed case without credit says what was missing: %s", (_, id, key, steps, next) => {
  const found = gaps(id, key, [steps])
  expect(found).toMatchObject({ id, scenario: "case-1", next: expect.stringMatching(next) })
  expect(found?.reason).toStartWith("Verify")
  // The advice already followed isn't given again.
  expect(found?.next).not.toContain("Add covers")
  expect(found?.rerun).toBe(`bun lapel test --target chrome --id Panel --layer browser --json`)
})

test.each<[string, keyof Coverage, Step[]]>([
  ["Panel/Save", commands, [page, open, click]],
  ["Panel/Load", "unverifiedAutomatic", [page, open]],
  ["Panel", "unverifiedPersistence", [page, open, click, close]],
  ["Panel", "unverifiedRefusal", [page, open, fault("refuse"), click]],
])("a failed or blocked case of %s explains its gap (%s)", (id, key, steps) => {
  expect(gaps(id, key, [{ status: "failed", steps }])).toMatchObject({
    reason: "failed",
    scenario: "case-1",
    next: "Fix the failing case in receipts[].failures, then run this group again.",
  })
  expect(gaps(id, key, [{ status: "blocked", steps: [] }])).toMatchObject({
    reason: "blocked",
    next: "Run this group where its browser and input are available.",
  })
  // The failure comes first, even when another case only missed something.
  expect(gaps(id, key, [steps, { status: "failed", steps }])).toMatchObject({
    reason: "failed",
    scenario: "case-2",
  })
})

test("a failure elsewhere on the page is no reason for a lifecycle gap", () => {
  const found = gaps("Panel", "unverifiedPersistence", [
    { status: "failed", steps: [page, open] },
    [page, open, text(1)],
  ])
  expect(found?.reason).toBe("VerifyLifecyclePersistence")
  expect(found?.next).toContain("close: true")
})

test("a covering case that --local skipped says where to run it", () => {
  expect(gaps("Panel/Save", commands, [[page, open, text(1)]], "chrome", 1)).toMatchObject({
    // The case that ran still covers it, and can be fixed here.
    scenario: "case-1",
  })
  expect(gaps("Panel/Save", commands, [], "chrome", 1)).toMatchObject({
    reason: "skipped",
    next: "Run this group where its browser and input are available.",
  })
})

test("a gap that no case aims at names the exact line to add", () => {
  const next = (id: string, key: keyof Coverage, target?: "firefox") => {
    const plan = planned([], [], { [key]: [id] })
    const { diagnostics, evidence } = assess(
      [],
      [receipt([covering("Other")], [[page]])],
      plan.coverage,
    )
    return explainGaps(unverified(plan, [], evidence, diagnostics, false), {
      entry: "/project/extension.ts",
      target: target ?? "chrome",
      options: { base: undefined, plan: false },
      plan,
      nodes,
    })[0]?.next
  }
  expect(next("Panel/Save", commands)).toContain(
    'popup.click("<selector>", { command: Commands.Save })',
  )
  expect(next("NewTab/Pin", commands)).toContain(
    'tab.click("<selector>", { command: Commands.Pin })',
  )
  expect(next("Panel/Load", "unverifiedAutomatic")).toContain("popup.expectText")
  expect(next("Panel/Load", "unverifiedAutomatic")).not.toContain("storage.seed")
  expect(next("Panel/Follow", "unverifiedAutomatic")).toContain("storage.seed")
  expect(next("Panel", "unverifiedPersistence")).toContain("close: true")
  expect(next("Panel", "unverifiedPersistence", "firefox")).toContain("popup.close()")
  expect(next("Panel", "unverifiedPersistence", "firefox")).not.toContain("close: true")
  expect(next("Panel", "unverifiedRefusal")).toContain("popup.refuseWrites()")
})

// Commands, queries and subscriptions of the page can be covered without an installation.
test("covers takes the page's own operations and compiles without an installation", () => {
  const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./popup.ts" })
  const Page = Browser.ContentScript("Page", {
    entry: "./page.ts",
    injection: "on-demand",
    world: "isolated",
    actions: { Copy: Action.make({}) },
  })
  const Shortcut = Browser.Command(
    "copy",
    { description: "Copy", shortcut: { default: "Alt+Shift+Y" } },
    Page.Copy,
  )
  const Commands = Panel.commands(
    Schema.String,
    { Save: { uses: {}, run: () => Effect.succeed("saved") } },
    {
      onDefect: () => "defect",
      subscriptions: { Follow: { uses: {}, stream: () => Stream.make("followed") } },
    },
  )
  const uses = { popup: BrowserTest.Popup }
  const source = import.meta.url
  const run = () => Effect.void
  expect(
    BrowserTest.scenario("covers", {
      source,
      target: Panel,
      covers: [Commands.Follow, Commands.Save],
      uses,
      run,
    }),
  ).toMatchObject({ covers: ["Panel/Follow", "Panel/Save"] })
  const invalid = () => {
    // @ts-expect-error a shortcut scenario proves only its own input
    BrowserTest.scenario("s", { source, target: Shortcut, covers: [Commands.Save], uses, run })
    // @ts-expect-error a page is no command of itself
    BrowserTest.scenario("p", { source, target: Panel, covers: [Panel], uses, run })
  }
  expect(invalid).toBeFunction()
})

test("inspect, explain and a strict plan agree on what a page does by itself", async () => {
  const cwd = join(import.meta.dir, "../storage/durable")
  const run = async (...args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../../src/cli/lapel.ts"), ...args, "--json"],
      { cwd, stdout: "pipe", stderr: "pipe" },
    )
    return JSON.parse(await new Response(child.stdout).text())
  }
  const plan = ["verify", "--clean", "--plan"]
  const [inspection, service, subscription, strict, relaxed, all] = await Promise.all([
    run("inspect"),
    run("explain", "NewTab/Note"),
    run("explain", "NewTab/Follow"),
    run(...plan, "--strict"),
    run(...plan),
    run("verify", "--all", "--clean", "--plan", "--strict"),
  ])
  const roles = Object.fromEntries(
    inspection.nodes.flatMap((node: Node) => (node.role ? [[node.id, node.role]] : [])),
  )
  expect(roles).toEqual({
    "NewTab/Follow": "subscription",
    "NewTab/Note": "service",
    "Popup/Follow": "subscription",
  })
  expect(service).toMatchObject({ service: true })
  expect(subscription).toMatchObject({ subscription: true })
  expect(strict).toMatchObject({
    ok: true,
    strict: true,
    status: "planned",
    rerun: "bun lapel verify --target chrome --clean --plan --strict --json",
    plan: {
      coverage: {
        unverifiedCommands: ["NewTab/Choose", "Popup/Edit", "Popup/Retry"],
        unverifiedAutomatic: ["NewTab/Follow", "Popup/Follow"],
        // The new tab writes only through its mount service.
        unverifiedPersistence: ["NewTab", "Popup"],
        unverifiedRefusal: ["NewTab", "Popup"],
      },
    },
  })
  expect(relaxed).not.toHaveProperty("strict")
  expect(relaxed.plan.coverage).not.toHaveProperty("unverifiedPersistence")
  expect(all).toMatchObject({ strict: true, results: [{ target: "chrome", strict: true }] })
  expect(all.rerun).toContain("--all --clean --plan --strict")
})
