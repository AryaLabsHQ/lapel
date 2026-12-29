import { expect, test } from "bun:test"
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { commitFixture } from "../../../../tests/agent-project.ts"
import type { RunnerJob } from "../../src/cli/runner-protocol.ts"

const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
const starter = join(import.meta.dir, "../../src/cli/starter")

// Keep the adapter, its log and any replayed reply outside the source inventory.
function fixture(safari = false) {
  const temp = mkdtempDisposableSync(join(import.meta.dir, "runner-"))
  const cwd = join(temp.path, "project")
  mkdirSync(cwd)
  for (const name of ["resources.ts", "page.ts"]) copyFileSync(join(starter, name), join(cwd, name))
  copyFileSync(join(starter, "scenario.ts"), join(cwd, "lapel.tests.ts"))
  const entry = join(cwd, "extension.ts")
  writeFileSync(
    entry,
    `
    import { Extension } from "@lapeljs/core"
    import * as Browser from "@lapeljs/core/browser"
    import * as Chrome from "@lapeljs/core/chrome"
    import * as Firefox from "@lapeljs/core/firefox"
    ${safari ? 'import * as Safari from "@lapeljs/core/safari"' : ""}
    import { Page } from "./resources.ts"
    export const shortcut = Browser.Command("mark-page", {
      description: "Outline the page",
      shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" },
    }, Page.Mark)
    export default Extension.make("Outline", {
      name: "Outline", version: "1.0",
      targets: [Chrome.Target(), Firefox.Target({
        id: "outline@lapel.example", dataCollection: { required: ["none"] }
      })${safari ? ", Safari.Target()" : ""}]
    }, shortcut)
  `,
  )
  const runner = join(temp.path, "trusted adapter")
  const log = join(temp.path, "jobs")
  return {
    [Symbol.dispose]: () => temp[Symbol.dispose](),
    remove: () => temp.remove(),
    cwd,
    path: cwd,
    runner,
    saved: join(temp.path, "saved"),
    jobs() {
      return existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : []
    },
    // A simulated response tests the CLI's evidence handling. No browser is launched.
    adapter(script = "console.log(reply)") {
      writeFileSync(
        runner,
        `#!${process.execPath}
        import { appendFileSync } from "node:fs"
        const job = await Bun.stdin.json().catch(() => null)
        const args = process.argv.slice(2)
        appendFileSync(${JSON.stringify(log)}, JSON.stringify({
          job, args, cwd:process.cwd(), inherited:process.env.RUNNER_CANARY
        })+"\\n")
        const entry = ${JSON.stringify(entry)}
        const probe = job.target === "firefox" ? "bidi" : "playwright"
        const reply = JSON.stringify({
          job, status:"executed", platform:"linux",
          browser:{target:job.target,version:"153.0",native:true},
          receipts:[{
            id:"mark-page", layer:"browser", revision:job.revision,
            attempted:1, passed:1, failed:0, failedCases:[], stale:false,
            scenarios:[{name:"OutlinePage", status:"passed", steps:[
              {op:"page.open",mode:"fixture",mechanism:"fixture"},
              {op:"page.expectAbsent",mode:"browser",mechanism:probe,probe:1},
              {op:"keyboard.press",mode:"native",mechanism:"x11",resource:"mark-page"},
              {op:"page.expectAttached",mode:"browser",mechanism:probe,probe:1}
            ]}]
          }]
        })
        console.error("PRIVATE_RUNNER_LOG")
        ${script}
      `,
        { mode: 0o700 },
      )
      return runner
    },
    verify(path: string, exitCode: number, ...args: string[]) {
      const result = Bun.spawnSync(
        [
          process.execPath,
          cli,
          "verify",
          ...(args.includes("--changed") || args.includes("--smart") ? [] : ["--clean"]),
          "--runner",
          path,
          "--json",
          ...args,
        ],
        { cwd, env: { ...process.env, RUNNER_CANARY: "PRIVATE_CREDENTIAL" } },
      )
      const output = result.stdout.toString()
      expect(result.stderr.toString()).toBe("")
      expect(output).not.toContain("PRIVATE_")
      expect(result.exitCode, output).toBe(exitCode)
      return JSON.parse(output)
    },
  }
}

test("planning does not run the adapter, build a package or save a baseline", () => {
  using p = fixture()
  const before = readdirSync(p.cwd)
  expect(p.verify(p.adapter(), 0, "--all", "--plan")).toMatchObject({
    ok: true,
    status: "planned",
    results: ["chrome", "firefox"].map((target) => ({
      target,
      artifact: null,
      browser: null,
      receipts: [],
    })),
  })
  expect(p.jobs()).toEqual([])
  expect(readdirSync(p.cwd)).toEqual(before)
})

test("--all dispatches each target once and binds its proof to the local package", () => {
  using p = fixture()
  const report = p.verify(p.adapter(), 0, "--all")
  expect(report).toMatchObject({ ok: true, status: "passed", targets: ["chrome", "firefox"] })
  const calls = p.jobs()
  expect(calls).toHaveLength(2)
  expect(calls[0].job.id).not.toBe(calls[1].job.id)
  expect(calls[0].job.artifactSha256).not.toBe(calls[1].job.artifactSha256)
  for (const [i, target] of report.targets.entries()) {
    const { job, args, cwd, inherited } = calls[i]
    expect(cwd).not.toBe(p.cwd)
    expect(inherited).toBeUndefined()
    expect(args).toEqual([target])
    expect(JSON.stringify(job)).not.toContain(p.cwd)
    expect(job).toMatchObject({
      protocol: 1,
      target,
      selection: [0],
      revision: report.revision,
      artifactSha256: report.results[i].artifact.sha256,
      toolchain: { bun: Bun.version, lapelSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    })
    expect(report.results[i]).toMatchObject({
      target,
      status: "passed",
      evidenceSummary: { installed: true, artifactMatched: true, passed: 1, failed: 0, blocked: 0 },
      unverified: [],
      runner: { platform: "linux", toolchain: job.toolchain },
      receipts: [
        {
          status: "passed",
          proof: { target, revision: job.revision, artifactSha256: job.artifactSha256 },
        },
      ],
      evidence: [{ id: "mark-page", status: "passed", outcome: "page.expectAttached" }],
    })
  }
})

test("a passing supplemental WebKit report leaves Safari triggers and the full matrix blocked", () => {
  using p = fixture(true)
  const adapter = p.adapter(`
    const result = JSON.parse(reply)
    if (job.target === "safari") {
      console.error(JSON.stringify({engine:"WKWebExtensionController",status:"passed",safariCredit:false}))
      result.platform = "darwin"
      result.browser = {target:"safari",version:"27.3",native:false}
      Object.assign(result.receipts[0], {
        passed:0, failed:1, failedCases:[1],
        scenarios:[{name:"OutlinePage", status:"blocked", steps:[], failedStep:"native"}],
      })
    }
    console.log(JSON.stringify(result))
  `)
  const report = p.verify(adapter, 1, "--all")
  expect(report).toMatchObject({
    ok: false,
    status: "blocked",
    targets: ["chrome", "firefox", "safari"],
    results: [
      { status: "passed" },
      { status: "passed" },
      {
        target: "safari",
        status: "blocked",
        checks: { safari: "passed", scenarios: "blocked" },
        evidenceSummary: {
          installed: true,
          artifactMatched: true,
          passed: 0,
          failed: 0,
          blocked: 1,
        },
        unverified: [{ id: "mark-page", reason: "blocked", required: "keyboard.press" }],
        runner: { platform: "darwin" },
        browser: { version: "27.3", native: false },
        receipts: [{ status: "blocked", grade: "not-run" }],
        evidence: [{ status: "blocked", grade: "not-run" }],
        diagnostics: [
          {
            code: "VerifyBlocked",
            field: "keyboard.press",
            next: expect.stringContaining("--runner"),
          },
        ],
      },
    ],
  })
  expect(JSON.stringify(report)).not.toContain("WKWebExtensionController")
})

test("only the coordinator needs a Git base for a changed job", () => {
  using p = fixture()
  const commit = commitFixture(p, "extension.ts", "resources.ts", "page.ts", "lapel.tests.ts")
  appendFileSync(join(p.cwd, "extension.ts"), "\n// changed")
  const report = p.verify(p.adapter(), 0, "--changed", "--base", "HEAD")
  expect(report.receipts[0].proof.base).toMatchObject({ commit, ref: "HEAD" })
  const [call] = p.jobs()
  expect(call.job.selection).toEqual([0])
  expect(call.job.planSha256).toBe(Bun.SHA256.hash(JSON.stringify(report.plan), "hex"))
  expect(JSON.stringify(call.job)).not.toContain(commit)
})

test("a non-file lockfile fails during runner inputs for single and multiple targets", () => {
  using p = fixture()
  mkdirSync(join(p.cwd, "..", "bun.lock"))
  const adapter = p.adapter()
  const diagnostic = {
    phase: "inputs",
    code: "VerifyRunnerInputs",
    field: "lockfile",
    next: expect.stringContaining("--runner"),
  }
  expect(p.verify(adapter, 1)).toMatchObject({
    status: "failed",
    checks: { inputs: "failed", typecheck: "not-run", build: "not-run" },
    diagnostics: [diagnostic],
  })
  expect(p.verify(adapter, 1, "--all")).toMatchObject({ ok: false, ...diagnostic })
  expect(p.jobs()).toEqual([])
})

test("a broken target definition fails before typechecking or dispatch", () => {
  using p = fixture()
  writeFileSync(join(p.cwd, "extension.ts"), 'throw new Error("PRIVATE_SOURCE")')
  expect(p.verify(p.adapter(), 1)).toMatchObject({
    status: "failed",
    checks: { inputs: "failed", typecheck: "not-run", build: "not-run" },
  })
  expect(p.jobs()).toEqual([])
})

test("changing the workspace lockfile invalidates proof even without source drift", () => {
  using p = fixture()
  const lock = join(p.cwd, "..", "bun.lock")
  writeFileSync(lock, "{}")
  const report = p.verify(
    p.adapter(`appendFileSync(${JSON.stringify(lock)}, "\\n"); console.log(reply)`),
    1,
    "--all",
  )
  expect(report.status).toBe("stale")
  expect(report.results[0].receipts[0].stale).toBe(true)
  expect(report.results[0].evidenceSummary).toEqual({
    installed: false,
    artifactMatched: false,
    passed: 0,
    failed: 0,
    blocked: 0,
  })
  expect(report.results[0].unverified).toEqual([
    {
      id: "mark-page",
      reason: "stale",
      required: "keyboard.press",
      next: "Repeat this group on a stable revision.",
      rerun: 'bun lapel verify --target chrome --clean --runner "${LAPEL_RUNNER:?}" --json',
    },
  ])
  expect(p.jobs()).toHaveLength(1)
  expect(p.jobs()[0].job.toolchain.lockfileSha256).toBe(Bun.SHA256.hash("{}", "hex"))
})

test.each(["blocked", "failed"] as const)(
  "a %s driver operation keeps the runner in the advice",
  (status) => {
    using p = fixture()
    const adapter = p.adapter(`
    const message = JSON.parse(reply)
    const receipt = message.receipts[0]
    Object.assign(receipt, { passed:0, failed:1, failedCases:[1] })
    const scenario = receipt.scenarios[0]
    Object.assign(scenario, { status:"${status}", failedStep:"keyboard.press", steps:scenario.steps.slice(0,2) })
    console.log(JSON.stringify(message))
  `)
    expect(p.verify(adapter, 1)).toMatchObject({
      status,
      diagnostics: [
        {
          ...(status === "blocked"
            ? { code: "VerifyBlocked", field: "keyboard.press" }
            : { code: "VerifyScenarioFailed" }),
          phase: "scenarios",
          next: expect.stringContaining("--runner"),
        },
      ],
      receipts: [{ status, scenarios: [{ status, failedStep: "keyboard.press" }] }],
      evidence: [{ status, grade: "not-run" }],
    })
    expect(p.jobs()).toHaveLength(1)
  },
)

test("a previous successful reply cannot be reused even for identical source and selection", () => {
  using p = fixture()
  const saved = JSON.stringify(p.saved)
  p.verify(
    p.adapter(`await Bun.write(${saved}, reply); console.log(reply)`),
    0,
    "--target",
    "chrome",
  )
  const replay = p.verify(
    p.adapter(`console.log(await Bun.file(${saved}).text())`),
    1,
    "--target",
    "chrome",
  )
  expect(replay).toMatchObject({
    ok: false,
    status: "failed",
    diagnostics: [{ code: "VerifyRunnerProtocol" }],
    receipts: [],
    evidence: [],
  })
  const [first, second] = p.jobs()
  expect(second.job.id).not.toBe(first.job.id)
  expect(second.job).toEqual({ ...first.job, id: second.job.id })
})

test("a source edit during a later job invalidates earlier proof across the whole matrix", () => {
  using p = fixture()
  const adapter = p.adapter(`
    if (job.target === "firefox") appendFileSync(entry,"\\n// saved during verification")
    console.log(reply)
  `)
  const report = p.verify(adapter, 1, "--all")
  expect(report).toMatchObject({
    ok: false,
    status: "stale",
    stale: true,
    diagnostics: [{ code: "VerifyStale" }],
    results: [
      {
        target: "chrome",
        ok: false,
        status: "stale",
        receipts: [{ status: "stale", stale: true }],
        evidence: [{ status: "stale" }],
      },
      { target: "firefox", ok: false, status: "stale" },
    ],
  })
})

test("a relative executable is rejected and an absent executable blocks verification", () => {
  using p = fixture()
  expect(p.verify("./adapter", 1)).toMatchObject({
    ok: false,
    phase: "parse",
    code: "LAPEL_ARGUMENTS",
    message: expect.stringContaining("absolute"),
  })
  expect(p.verify(p.runner, 1)).toMatchObject({
    ok: false,
    status: "blocked",
    diagnostics: [{ code: "VerifyRunnerUnavailable", next: expect.stringContaining("--runner") }],
  })
})

test.each([
  ["blocked", "VerifyRunnerBlocked"],
  ["failed", "VerifyRunnerFailed"],
] as const)("the runner can report %s without conferring proof", (status, code) => {
  using p = fixture()
  const adapter = p.adapter(`console.log(JSON.stringify({job,status:"${status}"}))`)
  expect(p.verify(adapter, 1)).toMatchObject({
    ok: false,
    status,
    diagnostics: [{ code, next: expect.stringMatching(/\S/) }],
    browser: null,
    receipts: [],
    evidence: [],
  })
  expect(p.jobs()).toHaveLength(1)
})

test.each([
  ["LAPEL_SAFARI_INSTALL", "manifest"],
  ["LAPEL_SAFARI_TEARDOWN", "session ended"],
] as const)("a Safari worker reports %s with safe coordinator advice", (code, hint) => {
  using p = fixture(true)
  const adapter = p.adapter(`console.log(JSON.stringify({job,status:"failed",code:"${code}"}))`)
  const result = p.verify(adapter, 1, "--target", "safari")
  expect(result).toMatchObject({
    status: "failed",
    diagnostics: [{ code, target: "safari", phase: "safari", next: expect.stringContaining(hint) }],
    browser: null,
    receipts: [],
    evidence: [],
  })
  expect(result.diagnostics[0].next).toContain("--runner")
  expect(p.jobs()).toHaveLength(1)
})

test("an offline Chrome installation block gives runner isolation guidance without fixture details", () => {
  using p = fixture()
  const installed = join(import.meta.dir, "../../../../tests/browser/installed/fixture")
  for (const file of ["extension.ts", "resources.ts", "worker.ts", "reader.ts", "popup.ts"])
    copyFileSync(join(installed, file), join(p.cwd, file))
  // The catalog needs a valid pin. This blocked adapter never reads the previous ZIP.
  writeFileSync(
    join(p.cwd, "lapel.tests.ts"),
    readFileSync(join(installed, "lapel.tests.ts"), "utf8")
      .replace("process.env.LAPEL_FIXTURE_SHA256", JSON.stringify("a".repeat(64)))
      .replace("process.env.LAPEL_FIXTURE_SIBLINGS", "false")
      .replace("process.env.LAPEL_FIXTURE_MIXED", "false"),
  )
  const adapter = p.adapter(`
    console.log(JSON.stringify({job, status:"blocked", code:"LAPEL_INSTALLATION_OFFLINE"}))
  `)
  const report = p.verify(adapter, 1, "--target", "chrome")
  expect(report).toMatchObject({
    ok: false,
    target: "chrome",
    status: "blocked",
    checks: { chrome: "blocked", scenarios: "not-run" },
    diagnostics: [
      {
        code: "LAPEL_INSTALLATION_OFFLINE",
        target: "chrome",
        phase: "chrome",
        next: expect.stringContaining("--network none"),
      },
    ],
    browser: null,
    receipts: [],
    evidence: [],
  })
  const jobs = p.jobs()
  expect(jobs).toMatchObject([{ job: { target: "chrome", selection: [0] } }])
  const emptyProfile = p.adapter(`
    const result = JSON.parse(reply)
    Object.assign(result.receipts[0], {
      id: "Capture", passed: 0, failed: 1, failedCases: [1],
      scenarios: [{name:"Upgrade", status:"blocked", code:"LAPEL_INSTALLATION_OFFLINE", failedStep:"session", steps:[]}]
    })
    console.log(JSON.stringify(result))
  `)
  expect(p.verify(emptyProfile, 1)).toMatchObject({
    status: "blocked",
    checks: { chrome: "passed" },
    evidenceSummary: { installed: false, artifactMatched: true, passed: 0, failed: 0, blocked: 1 },
    diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: "LAPEL_INSTALLATION_OFFLINE" }),
    ]),
  })
  const output = JSON.stringify({ report, jobs })
  for (const detail of [
    p.cwd,
    adapter,
    "PRIVATE_",
    "prior-item",
    "account-id",
    "Private article",
    "/read/article",
  ])
    expect(output).not.toContain(detail)
})

test("a mismatched runner blocks just that target and names the stale input", () => {
  using p = fixture()
  const adapter = p.adapter(`
    console.log(job.target === "chrome"
      ? JSON.stringify({job,status:"stale",field:"lockfile"}) : reply)
  `)
  expect(p.verify(adapter, 1, "--all")).toMatchObject({
    status: "blocked",
    stale: false,
    results: [
      {
        target: "chrome",
        status: "blocked",
        stale: false,
        receipts: [],
        diagnostics: [
          {
            code: "VerifyRunnerMismatch",
            target: "chrome",
            field: "lockfile",
            next: expect.stringContaining("--runner"),
          },
        ],
      },
      { target: "firefox", status: "passed", stale: false, receipts: [{ status: "passed" }] },
    ],
  })
  expect(p.jobs()).toHaveLength(2)
})

test("oversized output gives a live adapter time to release its runner", () => {
  using p = fixture()
  const adapter = p.adapter(`
    process.once("SIGTERM", () => {
      appendFileSync(${JSON.stringify(p.saved)}, "stopped")
      process.exit(0)
    })
    process.stdout.on("error", () => {})
    console.log(" ".repeat(1024 * 1024 + 1))
    setTimeout(() => process.exit(2), 10000)
  `)
  expect(p.verify(adapter, 1).diagnostics[0].code).toBe("VerifyRunnerProtocol")
  expect(readFileSync(p.saved, "utf8")).toBe("stopped")
  expect(p.jobs()).toHaveLength(1)
})

test("interrupting the coordinator waits for adapter teardown and cancels remaining targets", async () => {
  using p = fixture()
  const adapter = p.adapter(`
    process.once("SIGTERM", () => {
      setTimeout(() => {
        appendFileSync(${JSON.stringify(p.saved)}, " stopped")
        process.exit(0)
      }, 50)
    })
    appendFileSync(${JSON.stringify(p.saved)}, "started")
    setTimeout(() => process.exit(2), 10000)
  `)
  const child = Bun.spawn(
    [process.execPath, cli, "verify", "--all", "--runner", adapter, "--json"],
    {
      cwd: p.cwd,
      stdout: "ignore",
      stderr: "ignore",
      timeout: 4000,
    },
  )
  while (!existsSync(p.saved) && child.exitCode === null && !child.signalCode) await Bun.sleep(10)
  if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM")
  expect(await child.exited).not.toBe(0)
  expect(readFileSync(p.saved, "utf8")).toBe("started stopped")
  expect(p.jobs()).toHaveLength(1)
})

test.each([
  ["extra output", 'console.log("PRIVATE_DEBUG"); console.log(reply)'],
  ["nonzero exit", "console.log(reply); process.exitCode = 3"],
  ["oversized output", 'console.log(reply + " ".repeat(1024*1024))'],
  ["mismatched OS", 'console.log(JSON.stringify({...JSON.parse(reply),platform:"darwin"}))'],
  ["another browser's driver", 'console.log(reply.replaceAll("playwright","bidi"))'],
  [
    "unrecognized stale field",
    'console.log(JSON.stringify({job,status:"stale",field:"PRIVATE_INPUT"}))',
  ],
] as const)("rejects %s without retrying or awarding partial credit", (_, script) => {
  using p = fixture()
  expect(p.verify(p.adapter(script), 1)).toMatchObject({
    ok: false,
    status: "failed",
    diagnostics: [{ code: "VerifyRunnerProtocol", next: expect.stringMatching(/\S/) }],
    browser: null,
    receipts: [],
    evidence: [],
  })
  expect(p.jobs()).toHaveLength(1)
})

test("verify-runner bounds stdin before project access and never echoes invalid input", () => {
  // An empty directory makes a browser launch impossible, even on a matching host.
  using temp = mkdtempDisposableSync(join(import.meta.dir, "bad-job-"))
  function submit(input: string, exitCode: number, cwd = temp.path) {
    const child = Bun.spawnSync([process.execPath, cli, "verify-runner"], {
      cwd,
      stdin: Buffer.from(input),
    })
    expect(child.exitCode).toBe(exitCode)
    expect(child.stderr.toString()).toBe("")
    return JSON.parse(child.stdout.toString())
  }

  const hash = "a".repeat(64)
  const job: RunnerJob = {
    protocol: 1,
    id: crypto.randomUUID(),
    target: "chrome",
    selection: [],
    revision: hash,
    declarations: hash,
    inspectionSha256: hash,
    artifactSha256: hash,
    planSha256: hash,
    toolchain: { bun: Bun.version, lapelSha256: hash, lockfileSha256: null },
  }
  const padded = JSON.stringify(job).padEnd(64 * 1024)
  const accepted = submit(padded, 0)
  expect(accepted.job).toEqual(job)
  if (process.platform === "linux") expect(["stale", "failed"]).toContain(accepted.status)
  else expect(accepted.status).toBe("blocked")

  expect(submit(`${padded} `, 1)).toEqual({ status: "failed" })
  expect(submit("PRIVATE_BROKEN", 1)).toEqual({ status: "failed" })
  expect(readdirSync(temp.path)).toEqual([])
  if (process.platform === "linux" || process.platform === "darwin") {
    using p = fixture(true)
    mkdirSync(join(p.cwd, "..", "bun.lock"))
    const request = { ...job, target: process.platform === "darwin" ? "safari" : "chrome" }
    expect(submit(JSON.stringify(request), 0, p.cwd)).toEqual({
      job: request,
      status: "failed",
      code: "VerifyRunnerInputs",
    })
  }
})

test("smart runner failures preserve repeatable scope and stable identities across jobs", () => {
  using p = fixture()
  const commit = commitFixture(p, "extension.ts", "resources.ts", "page.ts", "lapel.tests.ts")
  const adapter = p.adapter(`
    const result = JSON.parse(reply)
    const receipt = result.receipts[0]
    Object.assign(receipt, {passed:0, failed:1, failedCases:[1], failures:[{
      case:1, category:"browser", file:"lapel.tests.ts", step:"keyboard.press", stepIndex:3,
      rerun:"bun lapel test --target chrome --id mark-page --layer browser --json"
    }]})
    const scenario = receipt.scenarios[0]
    Object.assign(scenario, {status:"failed", failedStep:"keyboard.press", steps:scenario.steps.slice(0,2)})
    console.log(JSON.stringify(result))
  `)
  const first = p.verify(adapter, 1, "--smart")
  expect(first).toMatchObject({
    status: "failed",
    selection: { mode: "smart", base: "HEAD", commit, scope: "all", reason: "unchanged" },
    evidenceSummary: { passed: 0, failed: 1, blocked: 0 },
    unverified: [{ id: "mark-page", required: "keyboard.press", reason: "failed" }],
    diagnostics: [
      {
        code: "VerifyScenarioFailed",
        failureId: expect.stringMatching(/^verify-[a-f0-9]+$/),
        rerun: first.rerun,
      },
    ],
    receipts: [{ failures: [{ case: 1, failureId: expect.stringMatching(/^verify-[a-f0-9]+$/) }] }],
  })
  expect(first.rerun).toBe(
    `bun lapel verify --target chrome --smart --base ${commit} --runner "\${LAPEL_RUNNER:?}" --json`,
  )
  expect(JSON.stringify(first)).not.toContain(adapter)
  appendFileSync(join(p.path, "page.ts"), "\n// edit")
  const second = p.verify(adapter, 1, "--smart", "--base", commit)
  expect(second.revision).not.toBe(first.revision)
  expect(second.receipts[0].failures[0].failureId).toBe(first.receipts[0].failures[0].failureId)
  expect(second.diagnostics[0].failureId).toBe(first.diagnostics[0].failureId)
})
