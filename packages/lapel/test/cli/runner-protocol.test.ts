import { expect, test } from "bun:test"
import { validObservation } from "../../src/cli/observations.ts"
import type { TestRef } from "../../src/cli/protocol.ts"
import {
  decodeRunnerJob,
  decodeRunnerReply,
  type RunnerJob,
} from "../../src/cli/runner-protocol.ts"
import { receipt } from "../../src/cli/tests.ts"

const revision = "a".repeat(64)
const job: RunnerJob = {
  protocol: 1,
  id: crypto.randomUUID(),
  target: "chrome",
  revision,
  declarations: "b".repeat(64),
  inspectionSha256: "c".repeat(64),
  artifactSha256: "d".repeat(64),
  planSha256: "e".repeat(64),
  toolchain: { bun: Bun.version, lapelSha256: "f".repeat(64), lockfileSha256: null },
  selection: [0],
}
const nodes = [
  { id: "Copy", type: "Browser.Command" },
  { id: "Panel", type: "Browser.Popup" },
  { id: "Storage/key", type: "Browser.Storage" },
]
const file = "lapel.tests.ts"
const shortcut = {
  id: "Copy",
  layer: "browser",
  file,
  name: "Shortcut",
  uses: ["page", "keyboard", "clipboard", "storage"],
}
const toolbar = { id: "Panel", layer: "toolbar", file } as const
const zero = {
  id: toolbar.id,
  layer: toolbar.layer,
  revision,
  attempted: 0,
  passed: 0,
  failed: 0,
  failedCases: [],
  stale: false,
}
const page = { op: "page.open", mode: "fixture", mechanism: "fixture" } as const
const key = { op: "keyboard.press", mode: "native", mechanism: "x11", resource: "Copy" } as const
const clipboard = { op: "clipboard.expectText", mode: "native", mechanism: "x11" } as const
const storage = {
  op: "storage.expectFields",
  mode: "browser",
  mechanism: "playwright",
  resource: "Storage/key",
}
const scenario = { name: shortcut.name, status: "passed", steps: [page, key, clipboard] } as const
const success = {
  ...receipt({ ...shortcut, entry: file, revision }, [true]),
  scenarios: [scenario],
}
const browser = { target: "chrome", version: "154.0.123.4", native: true } as const
const reply = { job, status: "executed", platform: "linux", browser, receipts: [success] } as const
const invalid = /^Invalid verification runner message$/
const decode = (message: unknown, expected = job, selected: readonly TestRef[] = [shortcut]) =>
  decodeRunnerReply(message, expected, selected, nodes)

test("a job carries only pinned metadata and ordered catalog indexes", () => {
  for (const selection of [[], [0], [1, 4]]) {
    const request = { ...job, selection }
    expect(decodeRunnerJob(request)).toEqual(request)
  }
  for (const change of [
    { src: "private" },
    { protocol: 2 },
    { id: "private" },
    { target: "other" },
    { revision: revision.toUpperCase() },
    { declarations: revision.slice(1) },
    { toolchain: { ...job.toolchain, bun: "private" } },
    { toolchain: { ...job.toolchain, path: "private" } },
    { toolchain: { ...job.toolchain, lockfileSha256: "private" } },
    ...[[-1], [1.5], [0, 0], [2, 1], [Number.MAX_SAFE_INTEGER + 1]].map((selection) => ({
      selection,
    })),
  ])
    expect(() => decodeRunnerJob({ ...job, ...change })).toThrow(invalid)
})

test("the host binds every reply to the request and rejects extra data at each nesting level", () => {
  expect(decode(reply)).toEqual(reply)
  for (const status of ["blocked", "failed"] as const) {
    expect(decode({ job, status })).toEqual({ job, status })
    expect(() => decode({ job, status, receipts: [] })).toThrow(invalid)
    expect(() => decode({ job: { ...job, id: crypto.randomUUID() }, status })).toThrow(invalid)
  }
  const mismatch = { job, status: "stale", field: "archive" } as const
  expect(decode(mismatch)).toEqual(mismatch)
  expect(() => decode({ ...mismatch, field: "PRIVATE" })).toThrow(invalid)
  expect(() => decode({ ...mismatch, job: { ...job, id: crypto.randomUUID() } })).toThrow(invalid)
  for (const change of [
    { selection: [1] },
    { id: crypto.randomUUID() },
    { target: "firefox" },
    { toolchain: { ...job.toolchain, lockfileSha256: revision } },
    ...["revision", "declarations", "artifactSha256", "inspectionSha256", "planSha256"].map(
      (field) => ({ [field]: "1".repeat(64) }),
    ),
  ])
    expect(() => decode({ ...reply, job: { ...job, ...change } })).toThrow(invalid)
  for (const change of [
    { status: "passed" },
    { diagnostics: ["private"] },
    { platform: "darwin" },
    ...[
      { target: "firefox" },
      { version: "105.9" },
      { version: "154.0-private" },
      { native: false },
      { profile: "private" },
    ].map((fields) => ({ browser: { ...browser, ...fields } })),
    ...[
      { id: "Other" },
      { layer: "scene" },
      { stale: true },
      { revision: job.declarations },
      { proof: "private" },
      { attempted: 2 },
      { failedCases: [1] },
      { clipboard: "system" },
    ].map((fields) => ({ receipts: [{ ...success, ...fields }] })),
  ])
    expect(() => decode({ ...reply, ...change })).toThrow(invalid)
})

test("a failed worker can send only a fixed code for its own target", () => {
  const failure = { job, status: "failed" } as const
  for (const code of ["VerifyRunnerBuild", "VerifyRunnerReceipt", "VerifyRunnerInputs"] as const)
    expect(decode({ ...failure, code })).toEqual({ ...failure, code })
  for (const code of ["LAPEL_SAFARI_INSTALL", "LAPEL_SAFARI_TEARDOWN", "PRIVATE_ERROR"])
    expect(() => decode({ ...failure, code })).toThrow(invalid)
  expect(() => decode({ ...failure, code: "VerifyRunnerBuild", message: "PRIVATE" })).toThrow(
    invalid,
  )
  expect(() => decode({ job, status: "blocked", code: "VerifyRunnerReceipt" })).toThrow(invalid)
})

test("Safari installation on macOS cannot carry toolbar, popup, native or WebKit evidence", () => {
  const request = { ...job, target: "safari", selection: [0, 1] } as const
  const safari = { target: "safari", version: "27.3", native: false } as const
  const panel = { ...shortcut, id: "Panel", uses: ["page", "popup"] }
  const blocked = { name: panel.name, status: "blocked", steps: [], failedStep: "native" } as const
  const scenarioGroup = {
    ...receipt({ ...panel, entry: file, revision }, [false]),
    scenarios: [blocked],
  }
  const result = {
    ...reply,
    job: request,
    platform: "darwin",
    browser: safari,
    receipts: [zero, scenarioGroup],
  } as const
  const check = (change: object) => decode({ ...result, ...change }, request, [toolbar, panel])
  expect(check({})).toEqual(result)
  const open = { op: "popup.open", resource: panel.id, mode: "browser", mechanism: "cdp" } as const
  expect(validObservation(safari, open)).toBe(false)
  const passed = {
    ...success,
    id: panel.id,
    scenarios: [
      {
        ...scenario,
        steps: [page, open, { op: "popup.expectText", mode: "browser", mechanism: "cdp" }],
      },
    ],
  }
  const fixture = {
    ...receipt({ ...toolbar, entry: file, revision }, [true]),
    clipboard: "fixture",
    clipboardAttempts: 1,
  }
  for (const change of [
    { platform: "linux" },
    { browser: { ...safari, version: "26.0" } },
    { browser: { ...safari, native: true } },
    { engine: "WKWebExtensionController", safariCredit: false },
    { receipts: [fixture, scenarioGroup] },
    { receipts: [zero, passed] },
    { receipts: [zero, { ...scenarioGroup, scenarios: [{ ...blocked, steps: [page] }] }] },
    {
      receipts: [zero, { ...scenarioGroup, scenarios: [{ ...blocked, failedStep: "display" }] }],
    },
  ])
    expect(() => check(change)).toThrow(invalid)
})

test("only a matching trigger and later assertion can pass a registered browser scenario", () => {
  const probe = { op: "page.expectAttached", mode: "browser", mechanism: "playwright", probe: 1 }
  const check = (fields: object) =>
    decode({ ...reply, receipts: [{ ...success, scenarios: [{ ...scenario, ...fields }] }] })
  expect(check({ steps: [page, key, storage, probe] }).status).toBe("executed")
  for (const fields of [
    { name: "Other" },
    { failedStep: "private" },
    { text: "private" },
    { status: "failed", failedStep: "effect" },
  ])
    expect(() => check(fields)).toThrow(invalid)
  for (const steps of [
    [],
    [key, clipboard],
    [page, key],
    [page, { ...key, mechanism: "webdriver" }, clipboard],
    [page, { ...key, mechanism: "macos" }, clipboard],
    [page, { ...key, mechanism: undefined }, clipboard],
    [page, key, { ...clipboard, mechanism: "fixture" }],
    [page, clipboard, key],
    [page, page, key, clipboard],
    [page, { ...key, resource: "Other" }, clipboard],
    [page, { ...key, mode: "fixture", mechanism: "fixture" }, clipboard],
    [page, key, { ...clipboard, mode: "browser", mechanism: "playwright" }],
    [page, key, { ...clipboard, resource: "private" }],
    [page, key, { ...clipboard, probe: 1 }],
    [page, key, { ...clipboard, value: "private" }],
    [page, key, { ...storage, resource: "Storage/unknown" }],
    [page, key, { ...storage, resource: "Copy" }],
    [page, key, { op: "page.expectAttached", mode: "browser", mechanism: "playwright" }],
    [page, key, { op: "popup.expectText", mode: "browser", mechanism: "playwright" }],
    [page, key, ...Array(255).fill(clipboard)],
  ])
    expect(() => check({ steps })).toThrow(invalid)
  const wrongTrigger = { ...scenario, steps: [page, { ...key, op: "menu.choose" }, clipboard] }
  expect(() =>
    decode({ ...reply, receipts: [{ ...success, scenarios: [wrongTrigger] }] }, job, [
      { ...shortcut, uses: [...shortcut.uses, "menu"] },
    ]),
  ).toThrow(invalid)
})

test("receipt order, case counts and failed indexes reflect selected groups, including duplicates by layer", () => {
  const selectedJob = { ...job, selection: [0, 2, 3] }
  const story = { id: "Copy", layer: "story", file }
  const tests = [shortcut, story, { ...shortcut, name: "Another" }]
  const failure = { name: "Another", status: "failed", steps: [page], failedStep: "keyboard.press" }
  const group = {
    ...receipt({ ...shortcut, entry: file, revision }, [true, false]),
    scenarios: [scenario, failure],
  }
  const other = receipt({ ...story, entry: file, revision }, [true])
  const check = (...receipts: unknown[]) =>
    decode({ ...reply, job: selectedJob, receipts }, selectedJob, tests)
  expect(check(group, other).status).toBe("executed")
  for (const receipts of [
    [group],
    [group, group],
    [other, group],
    [group, other, other],
    [success, other],
    [{ ...group, failedCases: [1] }, other],
    [{ ...group, failedCases: [3] }, other],
    [{ ...group, scenarios: [scenario, scenario] }, other],
    [{ ...group, scenarios: [scenario, { ...failure, failedStep: "private" }] }, other],
    [group, { ...other, scenarios: [] }],
  ])
    expect(() => check(...receipts)).toThrow(invalid)
})

test("native popup observations differ from fixture input, and missing Firefox displays preserve blocked cases", () => {
  const firefoxJob = { ...job, target: "firefox" } as const
  const firefox = { target: "firefox", version: "153.0", native: true }
  const panel = { ...shortcut, id: "Panel", uses: ["page", "popup"] }
  const open = { op: "popup.open", resource: "Panel", mode: "native", mechanism: "x11" }
  const click = { op: "popup.click", mode: "browser", mechanism: "webdriver" }
  const text = { op: "popup.expectText", mode: "browser", mechanism: "webdriver" }
  const popup = (steps: unknown[]) => [
    { ...success, id: panel.id, scenarios: [{ ...scenario, steps }] },
  ]
  const native = popup([page, open, click, text])
  const chrome = popup([
    page,
    { ...open, mode: "browser", mechanism: "cdp" },
    { ...click, mode: "fixture", mechanism: "fixture" },
    { ...text, mechanism: "cdp" },
  ])
  const check = (receipts: unknown[], fields = {}) =>
    decode(
      { ...reply, job: firefoxJob, browser: { ...firefox, ...fields }, receipts },
      firefoxJob,
      [panel],
    )
  expect(check(native).status).toBe("executed")
  expect(decode({ ...reply, receipts: chrome }, job, [panel]).status).toBe("executed")
  expect(() => check(chrome)).toThrow(invalid)
  expect(() => check(native, { version: "152.0" })).toThrow(invalid)
  expect(() => check(native, { native: false })).toThrow(invalid)
  const blocked = [
    {
      ...success,
      id: panel.id,
      passed: 0,
      failed: 1,
      failedCases: [1],
      scenarios: [{ name: panel.name, status: "blocked", steps: [], failedStep: "display" }],
    },
  ]
  expect(check(blocked, { native: false }).status).toBe("executed")
  expect(() => check(blocked)).toThrow(invalid)

  const passed = {
    ...receipt({ ...toolbar, entry: file, revision }, [true]),
    clipboard: "fixture",
    clipboardAttempts: 0,
  }
  const fixture = (result: unknown, native: boolean) =>
    decode(
      { ...reply, job: firefoxJob, browser: { ...firefox, native }, receipts: [result] },
      firefoxJob,
      [toolbar],
    )
  expect(fixture(zero, false).status).toBe("executed")
  expect(fixture(passed, true).status).toBe("executed")
  expect(() => fixture(zero, true)).toThrow(invalid)
  expect(() => fixture(passed, false)).toThrow(invalid)
  expect(() => fixture({ ...passed, clipboard: "system" }, true)).toThrow(invalid)
  expect(() => fixture({ ...passed, clipboardAttempts: null }, true)).toThrow(invalid)
})

test("a runner cannot name a command that its case or open page does not have", () => {
  const uses = (...ids: string[]) => ids.map((id) => ({ id, transport: "local" }))
  const catalog = [
    ...nodes.filter(({ id }) => id !== "Panel"),
    {
      id: "Panel",
      type: "Browser.Popup",
      uses: uses("Panel/Save", "Panel/Other", "Panel/Follow"),
    },
    { id: "Panel/Save", type: "Browser.PopupCommand" },
    { id: "Panel/Other", type: "Browser.PopupCommand" },
    { id: "Panel/Follow", type: "Browser.PopupCommand", role: "subscription" as const },
    { id: "NewTab", type: "Chrome.NewTab", uses: uses("NewTab/Pin") },
    { id: "NewTab/Pin", type: "Chrome.NewTabCommand" },
  ]
  const panel = {
    ...shortcut,
    id: "Panel",
    uses: ["page", "popup", "newTab", "storage"],
    covers: ["Panel/Follow", "Panel/Save"],
  }
  const cdp = { mode: "browser", mechanism: "cdp" }
  const playwright = { mode: "browser", mechanism: "playwright" }
  const open = { op: "popup.open", resource: "Panel", ...cdp }
  const close = { op: "popup.close", ...cdp }
  const click = { op: "popup.click", resource: "Panel/Save", ...cdp }
  const stored = { ...storage, changed: true }
  const text = { op: "popup.expectText", ...cdp, probe: 1, state: 1 }
  const tab = { op: "newTab.open", resource: "NewTab", tab: 1, ...playwright }
  const check = (...steps: unknown[]) =>
    decodeRunnerReply(
      { ...reply, receipts: [{ ...success, id: "Panel", scenarios: [{ ...scenario, steps }] }] },
      job,
      [panel],
      catalog,
    )
  for (const steps of [
    [page, open, click, stored],
    [page, open, text, click, { ...text, state: 2 }, close],
    [page, open, { ...click, closed: "same-task" }, open, stored],
  ])
    expect(check(...steps).status).toBe("executed")
  for (const steps of [
    // A command the case does not cover, one the extension lacks, and work that no click starts.
    [page, open, { ...click, resource: "Panel/Other" }, stored],
    [page, open, { ...click, resource: "Panel/Missing" }, stored],
    [page, open, { ...click, resource: "Panel/Follow" }, stored],
    // No popup is open, or it closed itself.
    [page, click, stored],
    [page, open, close, click, stored],
    [page, open, { ...click, closed: "same-task" }, click, stored],
    // The popup's command on another page.
    [tab, { op: "newTab.click", resource: "Panel/Save", tab: 1, ...playwright }, stored],
    // A synthetic click, a change on an input and a check that cannot report one.
    [page, open, { ...click, mode: "fixture", mechanism: "fixture" }, stored],
    [page, open, { ...click, changed: true }, stored],
    [page, open, click, { ...text, changed: true }],
    // Readings the host never assigned.
    [page, open, { ...text, state: 2 }, click, text],
    [page, open, { ...text, probe: 7 }, click, text],
  ])
    expect(() => check(...steps)).toThrow(invalid)
})

test("a session problem explains only a failed start or restart", () => {
  const session = "Chrome did not enable the extension."
  const owned = { ...shortcut, id: "Panel", uses: ["page", "popup", "browser"] }
  const restart = { op: "browser.restart", mode: "browser", mechanism: "cdp" }
  const check = (fields: object) =>
    decode(
      {
        ...reply,
        receipts: [
          {
            ...success,
            id: owned.id,
            passed: 0,
            failed: 1,
            failedCases: [1],
            scenarios: [{ name: owned.name, status: "failed", steps: [], session, ...fields }],
          },
        ],
      },
      job,
      [owned],
    ).status
  expect(check({ failedStep: "session" })).toBe("executed")
  expect(check({ failedStep: "browser.restart", steps: [page] })).toBe("executed")
  for (const fields of [
    { failedStep: "session", steps: [page] },
    { failedStep: "effect" },
    { failedStep: "popup.open", steps: [page] },
    { failedStep: "browser.restart", status: "blocked" },
    { failedStep: "session", session: "/Users/private/dist" },
    { status: "passed", steps: [page, restart] },
  ])
    expect(() => check(fields)).toThrow(invalid)
})
