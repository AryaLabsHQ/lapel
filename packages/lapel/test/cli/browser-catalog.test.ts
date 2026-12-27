import { expect, test } from "bun:test"
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  type BrowserSession,
  guardChromeProfile,
  type StepObservation,
} from "../../src/cli/browser-driver.ts"
import { appliesTo } from "../../src/cli/protocol.ts"
import { sourceRevision } from "../../src/cli/revision.ts"
import { runTests, testRefs } from "../../src/cli/tests.ts"
import { scenarioBudget } from "../../src/cli/verify-runner.ts"
import type { BrowserOperation } from "../../src/testing/protocol.ts"

function project(body: string) {
  const scratch = join(import.meta.dir, "../../../../.lapel")
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempDisposableSync(join(scratch, "scenario-"))
  const entry = join(dir.path, "extension.ts")
  writeFileSync(entry, "")
  writeFileSync(
    join(dir.path, "lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { BrowserTest as T } from "@lapeljs/core/testing"
    const target = {id:"copy"}
    export default [T.scenario("Copy", {
      target,
      uses:{ page:T.Page, keyboard:T.Keyboard, clipboard:T.Clipboard },
      run:({page,keyboard,clipboard}) => Effect.gen(function*(){
        yield* page.open({html:"<p>PRIVATE_FIXTURE</p>"})
        ${body}
      })
    })]
  `,
  )
  return {
    entry,
    [Symbol.dispose]: () => dir[Symbol.dispose](),
    async selection() {
      return {
        entry,
        revision: sourceRevision(entry),
        id: "copy",
        layer: "browser",
        tests: await testRefs(entry),
      }
    },
  }
}

// Exercise real catalog discovery, process isolation and Effect dispatch. No
// browser is launched here; test:native exercises the same boundary in Chromium.
function recordingSession(fail?: BrowserOperation, key?: StepObservation) {
  const operations: string[] = []
  const session: BrowserSession = {
    target: "chrome",
    version: "test",
    native: true,
    async scenario() {
      return {
        async step({ op }) {
          operations.push(op)
          if (fail === op) throw new Error("PRIVATE_BROWSER_FAILURE")
          if (key && op === "keyboard.press") return key
          if (op === "page.open" || op === "page.selectText")
            return { mode: "fixture", mechanism: "fixture" }
          return { mode: "native", mechanism: "x11" }
        },
        async [Symbol.asyncDispose]() {
          operations.push("dispose")
        },
      }
    },
    async runFixture() {
      throw new Error("Unexpected fixture")
    },
    async [Symbol.asyncDispose]() {},
  }
  return { operations, session }
}

test("a stalled shared profile is closed once and never used by the next case", async () => {
  let closes = 0
  const shared = guardChromeProfile(async () => {
    closes++
  }, 20)
  const pending = Promise.withResolvers<string>()
  expect(await shared(async () => "ready")).toBe("ready")
  await expect(shared(() => pending.promise)).rejects.toThrow("timed out")
  pending.resolve("late")
  let dispatched = false
  await expect(
    shared(async () => {
      dispatched = true
    }),
  ).rejects.toThrow("unavailable")
  expect(dispatched).toBe(false)
  expect(closes).toBe(1)
})

test("an early upgrade can use more than an equal share while later cases keep a reserve", async () => {
  const cases = Array.from({ length: 16 }, (_, index) => ({
    id: "Panel",
    file: "lapel.tests.ts",
    name: `Case${index}`,
    layer: "browser" as const,
  }))
  const end = performance.now() + 130_000
  const next = scenarioBudget(cases, end)
  // The first case has 55s, not the 8s that would cut off a healthy 12s upgrade.
  expect(next()).toBe(end - 15 * 5000)
  for (let left = 14; left >= 0; left--) expect(next()).toBe(end - left * 5000)
})

test("hung cases and a crashed browser child leave time for an independent result", async () => {
  using p = project("")
  writeFileSync(
    join(p.entry, "../lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { BrowserTest as T } from "@lapeljs/core/testing"
    const target = {id:"copy"}
    const installation = {network:"offline", origins:["https://example.test"]}
    const uses = {page:T.Page}
    export default [
      T.scenario("HungEffect", { target, installation, uses, run: () => Effect.never }),
      T.scenario("HungDriver", { target, installation, uses,
        run: ({page}) => page.open({url:"https://example.test/", html:"<p>PRIVATE</p>"})
      }),
      T.scenario("Exit", { target, uses, run: () => Effect.sync(() => process.exit(7)) }),
      T.scenario("Independent", {
        target, uses:{page:T.Page, keyboard:T.Keyboard, clipboard:T.Clipboard},
        run: ({page,keyboard,clipboard}) => Effect.gen(function*() {
          yield* page.open({html:"<p>PRIVATE</p>"})
          yield* keyboard.press(target)
          yield* clipboard.expectText("PRIVATE")
        })
      })
    ]
    `,
  )
  const selected = await p.selection()
  const { session, operations } = recordingSession()
  const pending = Promise.withResolvers<StepObservation>()
  const result = await runTests({
    ...selected,
    nextDeadline: scenarioBudget(selected.tests, performance.now() + 10_000),
    session: {
      ...session,
      async scenario(ref) {
        if (ref?.name !== "HungDriver") return session.scenario(ref)
        return {
          step() {
            operations.push("pending")
            return pending.promise
          },
          async [Symbol.asyncDispose]() {
            operations.push("closed")
            pending.reject(new Error("PRIVATE"))
          },
        }
      },
    },
  })
  expect(result.failedCases).toEqual([1, 2, 3])
  expect(
    result.scenarios?.map(({ name, status, failedStep }) => [name, status, failedStep]),
  ).toEqual([
    ["HungEffect", "failed", "effect"],
    ["HungDriver", "failed", "page.open"],
    ["Exit", "failed", "effect"],
    ["Independent", "passed", undefined],
  ])
  expect(operations).toEqual([
    "dispose",
    "pending",
    "closed",
    "dispose",
    "page.open",
    "keyboard.press",
    "clipboard.expectText",
    "dispose",
  ])
  expect(JSON.stringify(result)).not.toContain("PRIVATE")
}, 25_000)

test("an expired runner budget never starts another browser or dispatches a step", async () => {
  using p = project("yield* keyboard.press(target)")
  const selected = await p.selection()
  const { session, operations } = recordingSession()
  const result = await runTests({
    ...selected,
    session,
    nextDeadline: scenarioBudget(selected.tests, 0),
  })
  expect(operations).toEqual([])
  expect(result.scenarios).toEqual([
    { name: "Copy", status: "failed", failedStep: "effect", steps: [] },
  ])
})

test("driver observations are ordered, redacted and scoped to the exact registration", async () => {
  using p = project(`
    yield* keyboard.press(target)
    yield* clipboard.expectText("PRIVATE_EXPECTATION")
  `)
  const selected = await p.selection()
  const { session, operations } = recordingSession()
  const blocked = await runTests({ ...selected, session: { ...session, native: false } })
  expect(blocked.scenarios?.[0]).toEqual({
    name: "Copy",
    status: "blocked",
    steps: [],
    failedStep: "display",
  })
  expect(operations).toEqual([])
  const mismatched = selected.tests.map((test) => ({ ...test, name: "Other" }))
  await expect(runTests({ ...selected, tests: mismatched, session })).rejects.toMatchObject({
    fields: { code: "VerifyStale" },
  })
  expect(operations).toEqual(["dispose"])
  const report = await runTests({ ...selected, session })
  expect(report.scenarios).toEqual([
    {
      name: "Copy",
      status: "passed",
      steps: [
        { op: "page.open", mode: "fixture", mechanism: "fixture" },
        { op: "keyboard.press", resource: "copy", mode: "native", mechanism: "x11" },
        { op: "clipboard.expectText", mode: "native", mechanism: "x11" },
      ],
    },
  ])
  expect(JSON.stringify(report)).not.toContain("PRIVATE")
  expect(operations).toEqual([
    "dispose",
    "page.open",
    "keyboard.press",
    "clipboard.expectText",
    "dispose",
  ])
})

test("unsupported steps remain blocked after an Effect handles the failure", async () => {
  using p = project(`
    yield* keyboard.press(target).pipe(Effect.ignore)
    yield* keyboard.press(target).pipe(Effect.ignore)
    yield* clipboard.expectText("SECRET").pipe(Effect.ignore)
  `)
  const { session, operations } = recordingSession(undefined, { mode: "blocked" })
  const result = await runTests({ ...(await p.selection()), session })
  expect(result.scenarios?.[0]).toEqual({
    name: "Copy",
    status: "blocked",
    failedStep: "keyboard.press",
    steps: [{ op: "page.open", mode: "fixture", mechanism: "fixture" }],
  })
  expect(operations).toEqual(["page.open", "keyboard.press", "dispose"])
})

test("a WebDriver key cannot count as native keyboard input", async () => {
  using p = project(`
    yield* keyboard.press(target)
    yield* clipboard.expectText("SECRET")
  `)
  const { session, operations } = recordingSession(undefined, {
    mode: "browser",
    mechanism: "webdriver",
  })
  const result = await runTests({ ...(await p.selection()), session })
  expect(result.scenarios?.[0]).toEqual({
    name: "Copy",
    status: "failed",
    failedStep: "keyboard.press",
    steps: [{ op: "page.open", mode: "fixture", mechanism: "fixture" }],
  })
  expect(operations).toEqual(["page.open", "keyboard.press", "dispose"])
})

test("catching a failed input cannot retry it or convert it to evidence", async () => {
  using p = project(`
    yield* keyboard.press(target).pipe(Effect.ignore)
    yield* keyboard.press(target).pipe(Effect.ignore)
    yield* clipboard.expectText("PRIVATE_EXPECTATION").pipe(Effect.ignore)
  `)
  const { session, operations } = recordingSession("keyboard.press")
  const report = await runTests({ ...(await p.selection()), session })
  expect(report.scenarios?.[0]).toEqual({
    name: "Copy",
    status: "failed",
    failedStep: "keyboard.press",
    steps: [{ op: "page.open", mode: "fixture", mechanism: "fixture" }],
  })
  expect(operations).toEqual(["page.open", "keyboard.press", "dispose"])
  expect(JSON.stringify(report)).not.toContain("PRIVATE")
})

test.each([
  ['yield* keyboard.press({id:"other"})', "keyboard.press"],
  ["yield* keyboard.press(target)", "assertion"],
  ['yield* clipboard.expectText("PRIVATE")', "trigger"],
])(
  "a browser scenario requires its own trigger and subsequent observation (%s)",
  async (body, failedStep) => {
    using p = project(body)
    const { session } = recordingSession()
    const report = await runTests({ ...(await p.selection()), session })
    expect(report).toMatchObject({
      failed: 1,
      passed: 0,
      scenarios: [{ status: "failed", failedStep }],
    })
  },
)

test("Test.forTargets selects exactly one same-named scenario in the isolated runner", async () => {
  using p = project("")
  writeFileSync(
    join(p.entry, "../lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { BrowserTest as T, forTargets } from "@lapeljs/core/testing"
    const target = { id: "copy" }
    export default ["chrome","firefox"].map(browser => forTargets([browser], T.scenario("Copy", {
      target,
      uses:{ page:T.Page, keyboard:T.Keyboard, clipboard:T.Clipboard },
      run:({page,keyboard,clipboard}) => Effect.gen(function*(){
        const doc = yield* page.open({html:"<p>test</p>"})
        if (browser === "firefox") yield* doc.selectText("p")
        yield* keyboard.press(target)
        yield* clipboard.expectText("test")
      })
    })))
    `,
  )
  const selected = await p.selection()
  expect(selected.tests).toHaveLength(2)
  for (const target of ["chrome", "firefox"] as const) {
    const { session, operations } = recordingSession()
    const tests = selected.tests.filter((ref) => appliesTo(ref, target))
    const result = await runTests({ ...selected, tests, target, session: { ...session, target } })
    expect(result).toMatchObject({ attempted: 1, passed: 1 })
    expect(operations.includes("page.selectText")).toBe(target === "firefox")
  }
})
