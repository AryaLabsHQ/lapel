import { expect, test } from "bun:test"
import {
  assess,
  evaluate,
  type Requirement,
  receiptGrade,
  receiptStatus,
} from "../../src/cli/proof.ts"
import type { TestReceipt } from "../../src/cli/tests.ts"

type Scenario = NonNullable<TestReceipt["scenarios"]>[number]
const command: Requirement = { id: "Copy", required: "keyboard.press", registrations: ["Copy"] }
const key = { op: "keyboard.press", resource: "Copy", mode: "native", mechanism: "x11" } as const
const clipboard = { op: "clipboard.expectText", mode: "native", mechanism: "x11" } as const
const selected = [{ id: "Copy", name: "Shortcut", layer: "browser", file: "lapel.tests.ts" }]
const receipt = (...steps: Scenario["steps"]): TestReceipt => ({
  id: "Copy",
  layer: "browser",
  revision: "current",
  attempted: 1,
  passed: 1,
  failed: 0,
  failedCases: [],
  stale: false,
  scenarios: [{ name: "Shortcut", status: "passed", steps }],
})
const passed = (proof: TestReceipt) => ({ ...proof, status: "passed" as const })

test("native shortcut proof requires the named input and observed effect in order", () => {
  for (const steps of [
    [key],
    [clipboard, key],
    [{ ...key, resource: "Another" }, clipboard],
    [{ ...key, mode: "browser", mechanism: "playwright" }, clipboard],
    [{ ...key, mechanism: "webdriver" }, clipboard],
    [key, { ...clipboard, mechanism: "fixture" }],
    [key, { ...clipboard, mode: "fixture", mechanism: "fixture" }],
    [key, { op: "page.navigate", mode: "browser", mechanism: "playwright" }, clipboard],
    [key, { op: "menu.choose", resource: "Copy", mode: "native", mechanism: "x11" }, clipboard],
    [key, { op: "popup.click", mode: "browser", mechanism: "playwright" }, clipboard],
  ] as const) {
    expect(evaluate(command, [passed(receipt(...steps))])).toMatchObject({
      status: "incomplete",
      reason: "missing-outcome",
    })
  }
  const proof = receipt(key, clipboard)
  expect(receiptGrade(proof)).toBe("native-input")
  expect(evaluate(command, [passed(proof)])).toMatchObject({
    status: "passed",
    grade: "native-input",
    outcome: "clipboard.expectText",
  })
  expect(evaluate({ ...command, required: "menu.choose" }, [passed(proof)])).toMatchObject({
    status: "incomplete",
  })
  expect(
    evaluate({ ...command, required: "menu.choose" }, [
      passed(
        receipt(
          { ...key, op: "menu.choose" },
          { op: "storage.expectFields", mode: "browser", mechanism: "playwright" },
        ),
      ),
    ]),
  ).toMatchObject({ status: "passed", grade: "native-input", outcome: "storage.expectFields" })
})

test("native DOM proof needs a transition on the same document and selector across the input", () => {
  const absent = {
    op: "page.expectAbsent",
    mode: "browser",
    mechanism: "playwright",
    probe: 1,
  } as const
  const present = {
    op: "page.expectAttached",
    mode: "browser",
    mechanism: "playwright",
    probe: 1,
  } as const
  for (const steps of [
    [key, present],
    [key, absent, present],
    [absent, key, absent],
    [present, key, present],
    [absent, key, { ...present, probe: 2 }],
    [absent, { op: "page.navigate", mode: "fixture", mechanism: "fixture" }, key, present],
    [absent, key, { op: "page.open", mode: "fixture", mechanism: "fixture" }, present],
    [absent, key, { op: "page.click", mode: "browser", mechanism: "playwright" }, present],
    [absent, key, key, present],
    [absent, { ...key, resource: "Other" }, key, present],
    [absent, key, { ...present, mode: "fixture", mechanism: "fixture" }],
    [
      { op: "page.expectAbsent", mode: "browser", mechanism: "playwright" },
      key,
      { op: "page.expectAttached", mode: "browser", mechanism: "playwright" },
    ],
  ] as const) {
    expect(evaluate(command, [passed(receipt(...steps))])).toMatchObject({ status: "incomplete" })
  }
  for (const [before, after] of [
    [absent, present],
    [present, absent],
  ] as const) {
    expect(evaluate(command, [passed(receipt(before, key, after))])).toMatchObject({
      status: "passed",
      grade: "native-input",
      outcome: after.op,
    })
  }
})

test("one popup fixture cannot claim native input or a different popup", () => {
  const popup: Requirement = {
    id: "Panel",
    required: "popup.open",
    registrations: ["Panel", "Panel/Copy"],
  }
  const fixture: TestReceipt = { ...receipt(), layer: "chrome", id: "Panel/Copy" }
  expect(receiptGrade(fixture)).toBe("browser-triggered")
  expect(evaluate(popup, [passed(fixture)])).toMatchObject({
    status: "passed",
    grade: "browser-triggered",
    outcome: "fixture",
  })
  expect(evaluate(popup, [passed({ ...fixture, id: "Other" })])).toMatchObject({
    status: "incomplete",
    reason: "missing-test",
  })
  expect(evaluate(command, [passed({ ...fixture, id: "Copy" })])).toMatchObject({
    status: "incomplete",
    reason: "missing-test",
  })
  const browser = receipt(
    { op: "popup.open", resource: "Other", mode: "browser", mechanism: "playwright" },
    { op: "popup.expectText", mode: "browser", mechanism: "playwright" },
  )
  expect(evaluate(popup, [passed({ ...browser, id: "Panel" })])).toMatchObject({
    status: "incomplete",
  })
})

test("stale, mismatched, partial and blocked results never earn a passing receipt", () => {
  const proof = receipt(key, clipboard)
  expect(receiptStatus(proof, selected, "current")).toBe("passed")
  expect(receiptStatus(proof, selected, "older")).toBe("stale")
  expect(receiptStatus(proof, [...selected, ...selected], "current")).toBe("failed")
  expect(receiptStatus({ ...proof, id: "Other" }, selected, "current")).toBe("failed")
  expect(receiptStatus({ ...proof, attempted: 0 }, selected, "current")).toBe("failed")
  expect(
    receiptStatus(
      { ...proof, scenarios: [{ name: "Unrelated", steps: [key, clipboard], status: "passed" }] },
      selected,
      "current",
    ),
  ).toBe("failed")
  const blocked: TestReceipt = {
    ...proof,
    passed: 0,
    failed: 1,
    failedCases: [1],
    scenarios: [{ name: "Shortcut", steps: [], status: "blocked" }],
  }
  expect(receiptStatus(blocked, selected, "current")).toBe("blocked")
  expect(receiptGrade(blocked)).toBe("not-run")
  expect(evaluate(command, [{ ...blocked, status: "blocked" }])).toMatchObject({
    status: "blocked",
    grade: "not-run",
  })
})

test("a directly changed popup command needs its own registration, even with another passing fixture", () => {
  const popup: Requirement = {
    id: "Panel",
    required: "popup.open",
    registrations: ["Panel", "Panel/Copy", "Panel/Read"],
  }
  const fixture = passed({ ...receipt(), layer: "chrome", id: "Panel/Read" })
  const coverage = {
    directPopupCommands: ["Panel/Copy"],
    missingBrowser: ["Panel/Copy"],
    unverifiedTriggers: [],
  }
  expect(assess([popup], [fixture], coverage)).toMatchObject({
    status: "incomplete",
    diagnostics: [
      {
        code: "VerifyMissingPopupCommand",
        resource: "Panel/Copy",
        next: expect.stringContaining("Test.toolbar"),
      },
    ],
  })
  expect(assess([popup], [fixture], { ...coverage, directPopupCommands: [] })).toMatchObject({
    status: "passed",
    diagnostics: [],
  })
  expect(
    assess([popup], [fixture], {
      ...coverage,
      directPopupCommands: [],
      unverifiedEntries: ["Reader", "Visits"],
    }),
  ).toMatchObject({
    status: "passed",
    diagnostics: [{ code: "VerifyUnverifiedEntries", related: ["Reader", "Visits"] }],
  })
})
