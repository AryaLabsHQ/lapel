import { expect, test } from "bun:test"
import { installationResources, validInstallation } from "../../src/cli/installed-proof.ts"
import { cdp, fixture, playwright } from "../../src/cli/observations.ts"
import { assess, evaluate, receiptGrade, requirements } from "../../src/cli/proof.ts"
import type { TestRef } from "../../src/cli/protocol.ts"
import { decodeRunnerReply, type RunnerJob } from "../../src/cli/runner-protocol.ts"
import { receipt, type TestReceipt } from "../../src/cli/tests.ts"

type Scenario = NonNullable<TestReceipt["scenarios"]>[number]
const pin = "b".repeat(64)
const revision = "a".repeat(64)
const job: RunnerJob = {
  protocol: 1,
  id: crypto.randomUUID(),
  target: "chrome",
  revision,
  declarations: "c".repeat(64),
  inspectionSha256: "d".repeat(64),
  artifactSha256: "e".repeat(64),
  planSha256: "f".repeat(64),
  toolchain: { bun: Bun.version, lapelSha256: "9".repeat(64), lockfileSha256: null },
  selection: [0],
}
const automatic = { matches: ["https://site.test/*"], runAt: "document_idle" } as const
const nodes = [
  { id: "Worker", type: "Chrome.Worker" },
  { id: "Worker/Read", type: "Chrome.WorkerAction", from: ["Reader", "Panel"] },
  { id: "Worker/Write", type: "Chrome.WorkerAction", from: ["Panel"] },
  { id: "Panel", type: "Browser.Popup" },
  { id: "Storage/Test", type: "Browser.Storage" },
  { id: "Reader", type: "Browser.ContentScript", automatic },
  { id: "Other", type: "Browser.ContentScript", automatic },
  { id: "OnDemand", type: "Browser.ContentScript" },
].map((node) => ({ ...node, uses: [], permissions: [] }))
const resources = installationResources(nodes)
const fresh = {
  id: "Worker",
  name: "Capture",
  file: "lapel.tests.ts",
  layer: "browser",
  uses: ["background", "extension", "page", "popup", "storage"],
  targets: ["chrome"],
  installation: { network: "offline", origins: ["https://site.test"] },
} as const satisfies TestRef
const prior = { ...fresh, installation: { ...fresh.installation, previous: { sha256: pin } } }
const scriptTest = { ...fresh, id: "Reader" }
const panelTest = { ...fresh, id: "Panel" }
const open = { op: "page.open", ...fixture } as const
const navigate = { op: "page.navigate", ...fixture } as const
const script = { op: "page.expectScript", ...cdp, resource: "Reader" } as const
const attached = { op: "page.expectAttached", ...playwright, probe: 1, changed: true } as const
const action = {
  op: "page.expectAction",
  ...cdp,
  resource: "Worker/Read",
  caller: "Reader",
} as const
const panel = { op: "popup.open", ...cdp, resource: "Panel" } as const
const text = { op: "popup.expectText", ...cdp } as const
const direct = { op: "popup.expectAction", ...cdp, resource: "Worker/Write" } as const
const close = { op: "popup.close", ...cdp } as const
const click = { op: "popup.click", ...fixture } as const
const storage = { op: "storage.expectRaw", ...playwright, changed: true } as const
const checkpoint = { op: "storage.checkpoint", ...fixture } as const
const unchanged = { op: "storage.expectUnchanged", ...playwright } as const
const previous = { op: "extension.installPrevious", ...cdp } as const
const upgrade = { op: "extension.upgrade", ...cdp } as const
const sameId = { op: "extension.expectSameId", ...cdp } as const
const terminate = { op: "background.terminate", ...cdp } as const
const running = { op: "background.expectRunning", ...cdp } as const
const scenario = (...steps: Scenario["steps"]): Scenario => ({
  name: fresh.name,
  status: "passed",
  steps,
  ...(steps[0]?.op === "extension.installPrevious" && { previousSha256: pin }),
})
function group(ref: TestRef, result: Scenario) {
  return {
    ...receipt({ ...ref, entry: "extension.ts", revision }, [result.status === "passed"]),
    scenarios: [result],
    status: result.status,
  }
}
function decode(ref: TestRef, result: Scenario) {
  const { status, ...record } = group(ref, result)
  return decodeRunnerReply(
    {
      job,
      platform: "linux",
      status: "executed",
      browser: { target: "chrome", version: "161.0.1", native: false },
      receipts: [record],
    },
    job,
    [ref],
    nodes,
  )
}
function reject(ref: TestRef, result: Scenario) {
  expect(() => decode(ref, result)).toThrow(/^Invalid verification runner message$/)
}

test("only the current package can establish startup, a popup outcome or a covered action", () => {
  const testRef = { ...prior, covers: ["Worker/Read", "Reader"] }
  const passed = scenario(
    previous,
    checkpoint,
    open,
    upgrade,
    sameId,
    unchanged,
    open,
    script,
    action,
  )
  expect(validInstallation(passed, testRef, resources)).toBe(true)
  expect(decode(testRef, passed).status).toBe("executed")
  const { previousSha256, ...unpinned } = passed
  expect(previousSha256).toBe(pin)
  for (const result of [
    unpinned,
    { ...passed, previousSha256: revision },
    scenario(previous, open, script, action, upgrade, sameId, terminate, open, running),
    scenario(previous, upgrade, open, script, action),
    scenario(previous, upgrade, sameId, upgrade, open, script, action),
    scenario(previous, sameId, upgrade, open, script, action),
    scenario(previous, open, upgrade, sameId, script, action),
    scenario(previous, open, upgrade, sameId, navigate, script, action),
    scenario(previous, upgrade, sameId, open, script, action, unchanged),
    scenario(open, script, action),
  ])
    reject(testRef, result)
  reject(fresh, { ...scenario(open, action), previousSha256: pin })
  const oldPanel = scenario(previous, open, panel, text, close, upgrade, sameId)
  reject({ ...prior, id: "Panel" }, oldPanel)
  expect(
    evaluate({ id: "Panel", required: "popup.open", registrations: ["Panel"] }, [
      group(panelTest, oldPanel),
    ]).status,
  ).toBe("incomplete")
  expect(receiptGrade(group(prior, scenario(previous, open, panel, text)))).toBe("not-run")
})

test("cold startup has exactly one trigger and distinguishes a direct reply from a restart", () => {
  const [required] = requirements(
    { nodes },
    { affected: { ids: ["Worker"], actions: [], tests: [fresh], permissions: [] } },
  )
  if (!required) throw new Error("Missing worker requirement")
  const coverage = {
    unverifiedEntries: ["Worker"],
    unverifiedTriggers: [],
    directPopupCommands: [],
    missingBrowser: [],
  }
  for (const [trigger, steps] of [
    ["page.open", [terminate, open, running]],
    ["page.navigate", [open, terminate, navigate, script, running]],
    ["popup.open", [open, terminate, panel, running]],
  ] as const) {
    const result = scenario(...steps)
    expect(decode(fresh, result).status).toBe("executed")
    expect(assess([required], [group(fresh, result)], coverage)).toMatchObject({
      evidence: [{ outcome: "background.expectRunning", trigger }],
      diagnostics: [],
      status: "passed",
    })
  }
  expect(assess([required], [group(fresh, scenario(open, panel, direct))], coverage)).toMatchObject(
    {
      evidence: [
        {
          outcome: "popup.expectAction",
          caller: "Panel",
          action: "Worker/Write",
          grade: "browser-triggered",
        },
      ],
      diagnostics: [{ code: "VerifyUnverifiedEntries", related: ["Worker"] }],
      status: "passed",
    },
  )
  for (const result of [
    scenario(open, running),
    scenario(terminate, running),
    scenario(terminate, open, action, running),
    scenario(terminate, open, panel, running),
    scenario(terminate, open, { ...running, ...playwright }),
    scenario(terminate, open, running, terminate),
    scenario(terminate, open, navigate, running),
  ])
    reject(fresh, result)
})

test("script execution needs a same-document outcome and direct replies need an authorized caller", () => {
  for (const result of [
    scenario(open, script, attached),
    scenario(open, script, storage),
    scenario(open, script, action),
  ])
    expect(decode(scriptTest, result).status).toBe("executed")
  for (const result of [
    scenario(open, attached),
    scenario(open, script),
    scenario(script, attached),
    scenario(open, script, navigate, attached),
    scenario(open, script, panel, storage),
    scenario(open, script, { op: "storage.seed", ...fixture }, storage),
    scenario(open, script, { ...action, caller: "Other" }),
    scenario(open, script, { ...action, resource: "Worker/Write" }),
    scenario(open, script, { ...storage, resource: "PRIVATE" }),
    scenario(open, script, { ...attached, caller: "Reader" }),
    scenario(open, script, { ...action, ...playwright }),
    scenario(open, { ...script, resource: "OnDemand" }, attached),
  ])
    reject(scriptTest, result)
  reject(fresh, scenario(open, { ...action, caller: "Panel" }))
  reject(fresh, scenario(open, { ...action, caller: "Other" }))
  reject(fresh, scenario(direct))
  reject(panelTest, scenario(open, panel, direct))
  reject(panelTest, scenario(open, panel, click, direct, storage))
  expect(decode(panelTest, scenario(open, panel, text, direct)).status).toBe("executed")
  expect(decode(panelTest, scenario(open, panel, click, storage)).status).toBe("executed")
})

test("only a changed DOM or storage assertion from the current baseline can establish an outcome", () => {
  const unchangedStorage = { ...storage, changed: false }
  expect(
    decode(
      scriptTest,
      scenario(open, script, { ...attached, changed: false }, unchangedStorage, action),
    ).status,
  ).toBe("executed")
  expect(decode(panelTest, scenario(open, panel, click, unchangedStorage, text)).status).toBe(
    "executed",
  )
  reject(scriptTest, scenario(open, script, { ...attached, changed: false }))
  reject(scriptTest, scenario(open, script, { op: "page.expectAttached", ...playwright, probe: 1 }))
  for (const step of [
    storage,
    { op: "storage.expect", ...playwright, resource: "Storage/Test", changed: true },
    { op: "storage.expectFields", ...playwright, resource: "Storage/Test", changed: true },
  ] as const) {
    expect(decode(scriptTest, scenario(open, script, step)).status).toBe("executed")
    expect(decode(panelTest, scenario(open, panel, click, step)).status).toBe("executed")
    reject(scriptTest, scenario(open, script, { ...step, changed: false }))
    reject(panelTest, scenario(open, panel, click, { ...step, changed: false }))
    reject(panelTest, scenario(open, panel, step))
  }
  reject(scriptTest, scenario(open, script, { op: "storage.expectRaw", ...playwright }))
  reject(panelTest, scenario(open, panel, click, { op: "storage.expectRaw", ...playwright }))
  reject(scriptTest, scenario(open, panel, click, close, script, storage))
  reject(scriptTest, scenario(open, action, script, storage))
  reject(scriptTest, scenario(open, action, script, attached))
  reject(scriptTest, scenario(open, { op: "storage.seed", ...fixture }, script, storage))
  reject(panelTest, scenario(open, panel, click, { op: "storage.seed", ...fixture }, storage))
  expect(decode(scriptTest, scenario(open, panel, close, navigate, script, storage)).status).toBe(
    "executed",
  )
  expect(decode(panelTest, scenario(open, panel, direct, click, storage)).status).toBe("executed")
  expect(
    decode(scriptTest, scenario(open, script, { op: "page.click", ...playwright }, storage)).status,
  ).toBe("executed")
})

test("runner rejects impossible step histories even with independent passing evidence", () => {
  reject(panelTest, scenario(panel, text))
  for (const step of [
    navigate,
    script,
    action,
    attached,
    { op: "page.click", ...playwright },
  ] as const)
    reject(panelTest, scenario(open, panel, text, step))
  reject(panelTest, {
    ...scenario(open, panel, text, terminate),
    status: "failed",
    failedStep: "effect",
  })
  reject(panelTest, scenario(open, panel, text, terminate, navigate, running))
  reject(fresh, scenario(open, action, running))
  reject(fresh, scenario(terminate, open, running, running))
  reject(fresh, scenario(open, terminate, panel, running, running))
  for (const prefix of [
    [previous, open, script],
    [previous, open, action],
    [previous, open, panel, direct, close],
    [previous, open, panel],
  ])
    reject(prior, scenario(...prefix, upgrade, sameId, open, action))
  expect(
    decode(prior, scenario(previous, open, panel, text, close, upgrade, sameId, open, action))
      .status,
  ).toBe("executed")
})

test("blocked and failed prefixes retain their status without allowing free-form failures or invented pins", () => {
  const failed = {
    ...scenario(previous, open),
    status: "failed",
    failedStep: "extension.upgrade",
  } as const
  expect(decode(prior, failed).status).toBe("executed")
  expect(decode(prior, { ...failed, status: "blocked" }).status).toBe("executed")
  expect(decode(prior, { ...scenario(), status: "failed", failedStep: "session" }).status).toBe(
    "executed",
  )
  const setup = { ...scenario(), status: "blocked", failedStep: "session" } as const
  expect(decode(prior, setup).status).toBe("executed")
  expect(decode(fresh, setup).status).toBe("executed")
  const offline = { ...setup, code: "LAPEL_INSTALLATION_OFFLINE" } as const
  const missing = { ...setup, status: "failed", code: "LAPEL_PREVIOUS_ZIP" } as const
  expect(decode(prior, missing).status).toBe("executed")
  expect(decode(fresh, offline).status).toBe("executed")
  reject(fresh, missing)
  reject(prior, { ...offline, status: "failed" })
  reject(prior, { ...missing, status: "blocked" })
  reject(prior, { ...failed, code: missing.code })
  reject(prior, { ...setup, previousSha256: pin })
  reject(prior, { ...failed, status: "blocked", failedStep: "session" })
  reject(fresh, { ...setup, steps: [open] })
  reject(prior, { ...failed, failedStep: "PRIVATE" })
  reject(prior, { ...failed, failedStep: "keyboard.press" })
  reject(prior, { ...failed, previousSha256: revision })
  reject(prior, { ...failed, status: "passed" })
})

test("each registration must prove its own affected operations, unrelated gaps stay informational", () => {
  const covered = { ...scriptTest, covers: ["Worker/Read", "Worker"] }
  const sibling = { ...scriptTest, name: "Sibling" }
  const tests = [covered, sibling]
  const required = requirements(
    { nodes },
    {
      affected: {
        ids: ["Worker/Read", "Reader", "Worker/Write", "Other"],
        actions: ["Worker/Read", "Worker/Write"],
        permissions: [],
        tests,
      },
    },
  )
  expect(required.map((item) => item.id)).toEqual(["Worker/Read", "Reader", "Reader"])
  const coverage = {
    unverifiedEntries: ["Reader", "Other"],
    unverifiedActions: ["Worker/Read", "Worker/Write"],
    unverifiedTriggers: [],
    directPopupCommands: [],
    missingBrowser: [],
  }
  const first = scenario(open, script, action)
  const missing = scenario(open, script, attached)
  const result = (firstCase: Scenario) =>
    assess(
      required,
      [
        {
          ...group(covered, firstCase),
          attempted: 2,
          passed: 2,
          scenarios: [firstCase, { ...first, name: sibling.name }],
        },
      ],
      coverage,
    )
  expect(result(first)).toMatchObject({
    status: "passed",
    diagnostics: [
      { code: "VerifyUnverifiedEntries", related: ["Other"] },
      { code: "VerifyUnverifiedActions", related: ["Worker/Write"] },
    ],
  })
  expect(result(first).evidence[0]).toMatchObject({
    required: "worker.action",
    caller: "Reader",
    action: "Worker/Read",
    outcome: "page.expectAction",
    scenario: "Capture",
  })
  reject(covered, missing)
  expect(result(missing)).toMatchObject({
    status: "incomplete",
    diagnostics: [
      { code: "VerifyMissingOutcome", resource: "Worker/Read" },
      { code: "VerifyUnverifiedEntries", related: ["Other"] },
      { code: "VerifyUnverifiedActions", related: ["Worker/Read", "Worker/Write"] },
    ],
  })
})

test("a legacy popup cannot carry installed-only steps, failure labels or pins", () => {
  const legacy = {
    id: "Panel",
    layer: "browser",
    file: fresh.file,
    name: fresh.name,
    uses: ["page", "popup"],
  }
  const passed = scenario(open, panel, text)
  expect(decode(legacy, passed).status).toBe("executed")
  reject(legacy, { ...passed, previousSha256: pin })
  reject(legacy, scenario(open, panel, direct))
  for (const status of ["failed", "blocked"] as const)
    reject(legacy, { ...passed, status, failedStep: "page.expectScript" })
})
