import { expect, test } from "bun:test"
import { installationResources, validInstallation } from "../../src/cli/installed-proof.ts"
import { cdp, fixture, playwright } from "../../src/cli/observations.ts"
import { assess, evaluate, receiptGrade, receiptStatus, requirements } from "../../src/cli/proof.ts"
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
  reply: "success",
  ...cdp,
  resource: "Worker/Read",
  caller: "Reader",
} as const
const panel = { op: "popup.open", ...cdp, resource: "Panel" } as const
const text = { op: "popup.expectText", ...cdp } as const
const direct = {
  op: "popup.expectAction",
  ...cdp,
  resource: "Worker/Write",
  reply: "success",
} as const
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

test("offline setup advice is specific to installed Chrome jobs", () => {
  const blocked = { job, status: "blocked", code: "LAPEL_INSTALLATION_OFFLINE" } as const
  expect(decodeRunnerReply(blocked, job, [fresh], nodes)).toEqual(blocked)
  expect(() => decodeRunnerReply({ ...blocked, cause: "PRIVATE" }, job, [fresh], nodes)).toThrow()
  expect(() => decodeRunnerReply(blocked, job, [], nodes)).toThrow()
  const { installation, ...ordinary } = panelTest
  expect(installation.network).toBe("offline")
  expect(() => decodeRunnerReply(blocked, job, [ordinary], nodes)).toThrow()
  const other = { ...job, target: "firefox" } as const
  expect(() => decodeRunnerReply({ ...blocked, job: other }, other, [fresh], nodes)).toThrow()
})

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
  for (const step of [navigate, script, action, { op: "page.click", ...playwright }] as const)
    reject(panelTest, scenario(open, panel, text, step))
  // The page behind an open popup can be read, but not used.
  expect(decode(panelTest, scenario(open, panel, text, attached)).status).toBe("executed")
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
    reply: "success",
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

const ordinary = {
  id: "Panel",
  file: fresh.file,
  name: "Ordinary",
  layer: "browser",
  uses: ["page", "popup"],
} as const
const noGaps = { unverifiedTriggers: [], directPopupCommands: [], missingBrowser: [] }
function mixed(tests: TestRef[], scenarios: Scenario[]) {
  const first = tests[0]
  if (!first) throw new Error("Missing receipt owner")
  const result = {
    ...receipt(
      { ...first, entry: "extension.ts", revision },
      scenarios.map((item) => item.status === "passed"),
    ),
    scenarios,
  }
  return { ...result, status: receiptStatus(result, tests, revision) }
}

test("passing installed siblings retain their own action evidence when a fresh or pinned case fails or blocks", () => {
  const read = { ...fresh, covers: ["Worker/Read"] }
  const upgradeCase = { ...prior, name: "Upgrade", covers: ["Worker/Write"] }
  const unavailable = { ...fresh, name: "Unavailable" }
  const tests = [read, upgradeCase, unavailable]
  const required = requirements(
    { nodes },
    {
      affected: {
        ids: ["Worker", "Worker/Read", "Worker/Write"],
        actions: ["Worker/Read", "Worker/Write"],
        tests,
        permissions: [],
      },
    },
  )
  const pinned = {
    ...scenario(previous, upgrade, sameId, open, panel, direct),
    name: upgradeCase.name,
  }
  const current = scenario(open, action)
  const blocked = {
    ...scenario(),
    name: unavailable.name,
    status: "blocked",
    failedStep: "session",
  } as const
  const coverage = { ...noGaps, unverifiedActions: ["Worker/Read", "Worker/Write"] }
  for (const [first, second, readStatus, writeStatus, gaps] of [
    [
      current,
      { ...pinned, status: "failed", failedStep: "assertion" },
      "passed",
      "failed",
      ["Worker/Write"],
    ],
    [
      { ...current, status: "failed", failedStep: "assertion" },
      pinned,
      "failed",
      "passed",
      ["Worker/Read"],
    ],
    [current, pinned, "passed", "passed", []],
  ] as const) {
    const result = mixed(tests, [first, second, blocked])
    const assessment = assess(required, [result], coverage)
    expect(assessment.status).toBe(gaps.length ? "failed" : "blocked")
    expect(assessment.evidence.map((item) => item.status)).toEqual([
      readStatus,
      writeStatus,
      "blocked",
      readStatus,
      writeStatus,
    ])
    expect(assessment.diagnostics.map((item) => item.related)).toEqual(gaps.length ? [gaps] : [])
  }
})

test("malformed, partial and stale groups cannot supply a passing sibling", () => {
  const tests = [fresh, { ...prior, name: "Upgrade" }]
  const [required] = requirements(
    { nodes },
    { affected: { ids: ["Worker"], tests, permissions: [], actions: [] } },
  )
  if (!required) throw new Error("Missing requirement")
  const first = scenario(open, action)
  const failed = {
    ...scenario(previous),
    name: "Upgrade",
    status: "failed",
    failedStep: "extension.upgrade",
  } as const
  const result = mixed(tests, [first, failed])
  expect(evaluate(required, [result]).status).toBe("passed")
  for (const malformed of [
    { ...result, stale: true },
    { ...result, status: "stale" },
    { ...result, status: "incomplete" },
    { ...result, status: "passed" },
    { ...result, passed: 2 },
    { ...result, attempted: 0 },
    { ...result, failedCases: [1] },
    { ...result, scenarios: [first] },
    { ...result, scenarios: [first, { ...failed, name: first.name }] },
    { ...result, scenarios: [failed, first] },
    { ...result, scenarios: [{ ...first, failedStep: "effect" }, failed] },
    mixed([fresh], [first]),
    mixed(tests, [first, { ...scenario(), name: "Upgrade" }]),
  ] as const)
    expect(evaluate(required, [malformed]).status).not.toBe("passed")
})

test("mixed popup requirements distinguish installed cases from an ordinary popup with the same owner", () => {
  const partial = {
    ...scenario(open, panel, { op: "page.expectAbsent", ...playwright, probe: 1 }),
    name: ordinary.name,
  }
  const complete = { ...scenario(open, panel, text), name: ordinary.name }
  for (const [installed, passed] of [
    [panelTest, scenario(open, panel, text)],
    [{ ...prior, id: "Panel" }, scenario(previous, upgrade, sameId, open, panel, text)],
  ] as const) {
    const tests = [installed, ordinary]
    const required = requirements(
      { nodes },
      { affected: { ids: ["Panel"], tests, permissions: [], actions: [] } },
    )
    const assessPanel = (a: Scenario, b: Scenario) =>
      assess(required, [mixed(tests, [a, b])], noGaps)
    expect(assessPanel(passed, partial)).toMatchObject({
      status: "incomplete",
      evidence: [{ status: "passed", scenario: installed.name }, { status: "incomplete" }],
    })
    expect(assessPanel(passed, complete)).toMatchObject({
      status: "passed",
      evidence: [
        { status: "passed", scenario: installed.name },
        { status: "passed", scenario: ordinary.name },
      ],
    })
    expect(
      assessPanel({ ...passed, status: "failed", failedStep: "assertion" }, complete),
    ).toMatchObject({
      status: "failed",
      evidence: [{ status: "failed" }, { status: "passed", scenario: ordinary.name }],
    })
    expect(
      assessPanel(passed, { ...partial, status: "failed", failedStep: "effect" }),
    ).toMatchObject({
      status: "failed",
      evidence: [{ status: "passed", scenario: installed.name }, { status: "failed" }],
    })
  }
})

test("covering a panel from a worker keeps ordinary popup and command fixture requirements", () => {
  const installed = { ...fresh, covers: ["Panel"] }
  const worker = group(installed, scenario(open, panel, text, direct))
  const graph = {
    nodes: nodes.map((node) =>
      node.id === "Panel" ? { ...node, uses: [{ id: "Panel/Run" }] } : node,
    ),
  }
  for (const layer of ["browser", "chrome", "toolbar"] as const) {
    const popup = layer === "browser" ? ordinary : { id: "Panel/Run", layer, file: fresh.file }
    const required = requirements(graph, {
      affected: { ids: ["Panel"], tests: [installed, popup], permissions: [], actions: [] },
    })
    expect(assess(required, [worker], noGaps)).toMatchObject({
      status: "incomplete",
      evidence: [
        { status: "passed", scenario: installed.name },
        { status: "incomplete", reason: "missing-test" },
      ],
    })
    const ordinaryReceipt =
      layer === "browser"
        ? group(ordinary, { ...scenario(open, panel, text), name: ordinary.name })
        : {
            ...receipt({ ...popup, entry: "extension.ts", revision }, [true]),
            status: "passed" as const,
          }
    expect(assess(required, [worker, ordinaryReceipt], noGaps)).toMatchObject({
      status: "passed",
      evidence: [
        { status: "passed", scenario: installed.name },
        { status: "passed", outcome: layer === "browser" ? "popup.expectText" : "fixture" },
      ],
    })
  }
})

test("a runner keeps a declared failure reply and ordinary popup evidence beside a failed upgrade", () => {
  const upgradeCase = { ...prior, id: "Panel", name: "Upgrade" }
  const deniedCase = { ...panelTest, name: "Denied", covers: ["Worker/Write"] }
  const tests = [upgradeCase, deniedCase, ordinary]
  const request = { ...job, selection: [0, 1, 2] }
  const failed = {
    ...scenario(previous, open, panel, text, close),
    name: upgradeCase.name,
    status: "failed",
    failedStep: "extension.upgrade",
  } as const
  const call = { op: direct.op, resource: direct.resource, ...cdp } as const
  const denial = { ...call, reply: "failure" } as const
  const denied = { ...scenario(open, panel, text, denial, close), name: deniedCase.name }
  const regular = { ...scenario(open, panel, text, close), name: ordinary.name }
  const record = receipt({ ...upgradeCase, entry: "extension.ts", revision }, [false, true, true])
  const read = (scenarios: readonly unknown[]) =>
    decodeRunnerReply(
      {
        job: request,
        platform: "linux",
        status: "executed",
        browser: { target: "chrome", version: "161.0.1", native: false },
        receipts: [{ ...record, scenarios }],
      },
      request,
      tests,
      nodes,
    )
  const decoded = read([failed, denied, regular])
  if (decoded.status !== "executed" || !decoded.receipts[0]) throw new Error("Missing runner group")
  const result = decoded.receipts[0]
  expect(result).toMatchObject({
    attempted: 3,
    passed: 2,
    failedCases: [1],
    scenarios: [failed, denied, regular],
  })
  const required = requirements(
    { nodes },
    {
      affected: {
        ids: ["Panel", "Worker/Write"],
        actions: ["Worker/Write"],
        tests,
        permissions: [],
      },
    },
  )
  const assessment = assess(
    required,
    [{ ...result, status: receiptStatus(result, tests, revision) }],
    {
      ...noGaps,
      unverifiedActions: ["Worker/Write"],
    },
  )
  expect(assessment).toMatchObject({
    status: "failed",
    diagnostics: [],
    evidence: [
      {
        id: "Worker/Write",
        status: "passed",
        scenario: "Denied",
        outcome: "popup.expectAction",
        caller: "Panel",
        reply: "failure",
      },
      { id: "Panel", status: "failed", scenario: "Upgrade", grade: "not-run" },
      { id: "Panel", status: "passed", scenario: "Denied", outcome: "popup.expectText" },
      { id: "Panel", status: "passed", scenario: "Ordinary", outcome: "popup.expectText" },
    ],
  })
  expect(JSON.stringify({ decoded, assessment })).not.toContain("https://site.test")
  for (const scenarios of [
    [failed, regular, denied],
    [{ ...failed, previousSha256: revision }, denied, regular],
    [failed, { ...denied, steps: [open, panel, text, { ...denial, error: "PRIVATE" }] }, regular],
    [failed, { ...denied, steps: [open, panel, text, call] }, regular],
    [
      failed,
      { ...denied, steps: [open, panel, text, { ...denial, resource: "Worker/Read" }] },
      regular,
    ],
    [failed, { ...denied, steps: [open, panel, { ...text, reply: "failure" }, denial] }, regular],
    [failed, denied, { ...regular, steps: [open, panel, text, denial] }],
  ])
    expect(() => read(scenarios)).toThrow(/^Invalid verification runner message$/)
})
