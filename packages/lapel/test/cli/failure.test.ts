import { expect, test } from "bun:test"
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expectChecked } from "@lapeljs/core/testing"
import { Effect, Exit, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import type { BrowserSession } from "../../src/cli/browser-driver.ts"
import type { Inspection } from "../../src/cli/check.ts"
import { listen } from "../../src/cli/dev/ipc.ts"
import { TestWorkers } from "../../src/cli/dev/test-worker.ts"
import {
  BrowserFailure,
  browserFailure,
  CaseFailure,
  caseFailures,
  validFailures,
} from "../../src/cli/failure.ts"
import { effectResult } from "../../src/cli/failure-effect.ts"
import { sourceRevision } from "../../src/cli/revision.ts"
import { caseResults, runTests, type TestReceipt, testRefs } from "../../src/cli/tests.ts"
import { warmReport } from "../../src/cli/warm.ts"

const id = "Panel/Copy"
const layer = "scene"
const file = "Panel.cases.ts"
const rerun = "bun lapel test --target chrome --id Panel/Copy --layer scene --json"

function project() {
  const scratch = join(import.meta.dir, "../../../../.lapel")
  mkdirSync(scratch, { recursive: true })
  return mkdtempDisposableSync(join(scratch, "failure-"))
}

test("cold and standby workers keep matching source locations and omit assertion values", async () => {
  using tmp = project()
  const entry = join(tmp.path, "extension.ts")
  writeFileSync(entry, "")
  writeFileSync(join(tmp.path, "lapel.tests.ts"), 'export { default } from "./Panel.cases.ts"')
  writeFileSync(
    join(tmp.path, file),
    `import assert from "node:assert/strict"
import { Effect } from "effect"
import { scene } from "@lapeljs/core/testing"
const check = Effect.sync(() => {
  assert.equal("private-pairing-value", "private-expected")
})
export default [
  scene("${id}", import.meta.url, Effect.void),
  scene("${id}", import.meta.url, check),
  scene("${id}", import.meta.url, Effect.fail({private:"token"})),
]`,
  )
  const tests = await testRefs(entry)
  const graph: Inspection = {
    target: "chrome",
    ok: true,
    revision: sourceRevision(entry),
    permissions: {},
    nodes: [{ id, type: "Browser.PopupCommand", permissions: [], uses: [] }],
    tests,
  }
  const command = { type: "test", id, layer } as const
  const workers = new TestWorkers(entry, join(tmp.path, "dist"))
  workers.prime(graph)
  try {
    const standby = await workers.run(command, graph, () => true)
    if (!standby) throw new Error("Expected a standby worker")
    expect(standby).toMatchObject({
      attempted: 3,
      passed: 1,
      failedCases: [2, 3],
      failures: [
        { case: 2, file, line: 5, category: "assertion", rerun },
        { case: 3, file, category: "effect", rerun },
      ],
    })
    expect(JSON.stringify(standby)).not.toContain("private")
    expect(JSON.stringify(standby)).not.toContain(tmp.path)
    expect(await runTests({ ...command, entry, tests, revision: graph.revision })).toEqual(standby)
  } finally {
    await workers.close()
  }
})

test("Effect UI custom element locators distinguish false from a missing property", async () => {
  const Switch = Html.customElement({ tag: "ui-switch", properties: { checked: Schema.Boolean } })
  const Toggle = Html.component({
    name: "Toggle",
    message: UiSchema.TaggedEnum({ Toggle: {} }),
    model: Schema.Boolean,
  }).make({
    init: () => false,
    update: { Toggle: ($) => !$.model },
    view: (h, checked) => Switch(h).id("toggle").checked(checked).children("private-label"),
  })
  const locator = Locator.attr("id", "toggle")
  expect(expectChecked(locator, false).all({ tag: "ui-switch", attrs: { id: "toggle" } })).toEqual(
    [],
  )
  const result = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(Toggle, {})
        scene.expect(expectChecked(locator, false)).toExist()
        scene.expect(expectChecked(locator)).toBeAbsent()
        scene.expect(locator).toHaveText("private-mismatch")
      }),
    ),
  )
  const detail = effectResult(result, import.meta.url)
  expect(detail).toEqual({
    category: "assertion",
    assertion: "toHaveText",
    line: expect.any(Number),
  })
  expect(effectResult(result, import.meta.resolve("./tests.test.ts"))).toEqual({
    category: "assertion",
    assertion: "toHaveText",
  })
  const hostile = Object.defineProperty(new Error(), "stack", {
    get() {
      throw new Error("private")
    },
  })
  expect(effectResult(Exit.die(hostile), import.meta.url)).toEqual({ category: "defect" })
})

test("browser diagnostics identify a control without carrying its selector, name or exception", () => {
  const step = {
    op: "popup.control",
    control: { kind: "expectSingleLine", locator: { role: "button", name: "private-name" } },
  } as const
  const measurement = { kind: "lines", expected: 1, actual: 2 } as const
  const detail = browserFailure(step, new BrowserFailure({ category: "mismatch", measurement }), 1)
  expect(() => caseResults([detail])).toThrow()
  expect(detail).toEqual({
    category: "mismatch",
    step: step.op,
    stepIndex: 1,
    control: "expectSingleLine",
    locator: "role",
    measurement,
  })
  const ref = {
    id,
    layer: "browser",
    file,
    installation: { network: "offline", origins: ["https://test.invalid"] },
  } as const
  const failures = caseFailures([detail], [ref], "chrome")
  expect(failures[0]?.rerun).toBe(
    "bun lapel test --target chrome --id Panel/Copy --layer browser --offline --json",
  )
  const receipt: TestReceipt = {
    id,
    layer: "browser",
    revision: "a".repeat(64),
    attempted: 1,
    passed: 0,
    failed: 1,
    failedCases: [1],
    stale: false,
    scenarios: [{ name: "Scenario", steps: [], status: "failed", failedStep: step.op }],
    failures,
  }
  expect(validFailures(receipt, [ref], "chrome")).toBeTrue()
  expect(validFailures(receipt, [{ ...ref, file: "other.ts" }], "chrome")).toBeFalse()
  expect(validFailures(receipt, [ref], "firefox")).toBeFalse()
  expect(validFailures({ ...receipt, failedCases: [2] }, [ref], "chrome")).toBeFalse()
  const decode = Schema.decodeUnknownOption(CaseFailure, { onExcessProperty: "error" })
  const check = (value: unknown) => decode(value)._tag === "Some"
  expect(check(failures[0])).toBeTrue()
  for (const change of [
    { line: -1 },
    { file: "../private.ts" },
    { control: "fill" },
    { stepIndex: 257 },
    { locator: "private-name" },
    { measurement: { ...measurement, actual: Infinity } },
    { measurement: { ...measurement, value: "private" } },
    { measurement: { ...measurement, actual: 1.5 } },
    { measurement: { ...measurement, actual: 1_000_001 } },
    { rerun: "echo private" },
    { rerun: rerun.replace("Copy", "Copy;private") },
    { rerun: rerun.replace("chrome", "private") },
    { rerun: rerun.replace("--json", "--offline --json") },
    { step: "page.navigate" },
    { category: "private" },
    { missingOutcome: "Panel/Copy" },
    { category: "duplicate-screenshot", measurement: undefined },
    { category: "screenshot-limit", measurement: undefined },
    { assertion: "private" },
  ])
    expect(check({ ...failures[0], ...change })).toBeFalse()
  expect(browserFailure(step, new Error("private"))).toEqual({
    category: "browser",
    step: "popup.control",
    control: "expectSingleLine",
    locator: "role",
  })
})

test("a missing outcome must name a declared resource in a completed installed case", () => {
  const ref = {
    id: "Panel",
    layer: "browser",
    file,
    covers: [id],
    installation: { network: "offline", origins: ["https://test.invalid"] },
  } as const
  const detail = { category: "assertion", missingOutcome: id } as const
  expect(() => caseResults([detail])).toThrow()
  const failures = caseFailures([detail], [ref], "chrome")
  const receipt: TestReceipt = {
    id: ref.id,
    layer: ref.layer,
    revision: "a".repeat(64),
    attempted: 1,
    passed: 0,
    failed: 1,
    failedCases: [1],
    stale: false,
    scenarios: [{ name: "Scenario", steps: [], status: "failed", failedStep: "assertion" }],
    failures,
  }
  expect(validFailures(receipt, [ref], "chrome")).toBeTrue()
  expect(validFailures(receipt, [{ ...ref, covers: [] }], "chrome")).toBeFalse()
  expect(validFailures({ ...receipt, scenarios: [] }, [ref], "chrome")).toBeFalse()
  expect(Schema.is(CaseFailure)({ ...failures[0], missingOutcome: "not an ID" })).toBeFalse()
})

test.each([true, false])(
  "a measured failure includes a line only in its registered source (direct=%s)",
  async (direct) => {
    using tmp = project()
    const entry = join(tmp.path, "extension.ts")
    writeFileSync(entry, "")
    const browser = "Panel.browser.ts"
    const statement = 'popup.button("private-name").expectSingleLine()'
    writeFileSync(join(tmp.path, "lapel.tests.ts"), 'export { default } from "./Panel.browser.ts"')
    writeFileSync(
      join(tmp.path, "private-helper.ts"),
      `export function check(popup) {
    const result = ${statement}
    return result
  }`,
    )
    const body = `import { Effect } from "effect"
    import { BrowserTest as T } from "@lapeljs/core/testing"
    import { check } from "./private-helper.ts"
    const panel = { id: "Panel" }
    export default [T.scenario("Wrap", {
      source: import.meta.url, target: panel, installation: {network: "offline", origins:["https://fixture.test"]},
      uses: {page:T.Page, popup:T.Popup},
      run:({page,popup}) => Effect.gen(function*() {
        yield* page.open({url:"https://fixture.test",html:"<p>private-fixture</p>"})
        yield* popup.open(panel)
        yield* ${direct ? statement : "check(popup)"}
      })
    })]
  `
    writeFileSync(join(tmp.path, browser), body)
    const measurement = { kind: "lines", expected: 1, actual: 2 } as const
    const session: BrowserSession = {
      target: "chrome",
      native: false,
      version: "test",
      async scenario() {
        return {
          async step(step) {
            if (step.op === "page.open") return { mode: "fixture", mechanism: "fixture" }
            if (step.op === "popup.open") return { mode: "browser", mechanism: "cdp" }
            throw new BrowserFailure({ category: "mismatch", measurement })
          },
          async [Symbol.asyncDispose]() {},
        }
      },
      async runFixture() {
        throw new Error("Unexpected toolbar fixture")
      },
      async [Symbol.asyncDispose]() {},
    }
    const tests = await testRefs(entry)
    const receipt = await runTests({
      entry,
      revision: sourceRevision(entry),
      id: "Panel",
      layer: "browser",
      tests,
      session,
    })
    expect(receipt).toMatchObject({
      failedCases: [1],
      failures: [
        {
          case: 1,
          category: "mismatch",
          control: "expectSingleLine",
          stepIndex: 3,
          measurement,
          rerun: "bun lapel test --target chrome --id Panel --layer browser --offline --json",
        },
      ],
      scenarios: [{ name: "Wrap", status: "failed", failedStep: "popup.control" }],
    })
    expect(receipt.failures?.[0]?.file).toBe(browser)
    expect(receipt.failures?.[0]?.line).toBe(direct ? 11 : undefined)
    expect(JSON.stringify(receipt)).not.toContain(tmp.path)
    expect(validFailures(receipt, tests, "chrome")).toBeTrue()
    expect(JSON.stringify(receipt)).not.toContain("private")
  },
)

test("the warm client rejects injected commands and payloads without replay", async () => {
  using tmp = project()
  const entry = join(tmp.path, "extension.ts")
  const failure = { category: "defect", file, case: 1, rerun }
  let change: object = {}
  let calls = 0
  const close = await listen(entry, async () => {
    calls++
    return {
      id,
      layer,
      revision: "a".repeat(64),
      attempted: 1,
      passed: 0,
      failed: 1,
      failedCases: [1],
      stale: false,
      failures: [{ ...failure, ...change }],
    }
  })
  const run = () => warmReport(["test", entry, "--id", id, "--layer", layer, "--json"])
  try {
    expect(await run()).toMatchObject({ failures: [failure] })
    for (change of [
      { rerun: rerun.replace("Copy", "Other") },
      { line: 0 },
      { file: "/private.ts" },
      { cause: "private" },
      { category: "browser" },
    ]) {
      expect(await run()).toMatchObject({ code: "LAPEL_SESSION_UNAVAILABLE" })
    }
    expect(calls).toBe(6)
  } finally {
    close()
  }
})
