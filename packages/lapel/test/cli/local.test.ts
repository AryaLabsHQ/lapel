import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { agentProject } from "../../../../tests/agent-project.ts"
import { ranCases } from "../../src/cli/local.ts"
import type { TestRef } from "../../src/cli/protocol.ts"
import type { TestReceipt } from "../../src/cli/tests.ts"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

// A browser that is not installed, so the outcome is the same on every machine.
const env = { ...process.env, LAPEL_FIREFOX_EXECUTABLE_PATH: join(root, "no-such-firefox") }

function verify(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, cli, "verify", ...args, "--json"], { cwd, env })
  const report = JSON.parse(result.stdout.toString())
  expect(result.exitCode).toBe(report.ok ? 0 : 1)
  return report
}

test("a local run is partial, names what it skipped and counts none of it", () => {
  using project = agentProject()
  const report = verify(project.path, "--target", "firefox", "--clean", "--local")
  expect(report).toMatchObject({ ok: true, status: "partial", browser: null })
  expect(report.skipped.length).toBeGreaterThan(0)
  for (const skip of report.skipped) {
    expect(skip.id).toBeString()
    expect(skip.name).toBeString()
    expect(skip.reason).toBe("Firefox is not installed or could not start here.")
    expect(skip.rerun).toEndWith("--target firefox --clean --offline --json")
  }
  const skipped = new Set(report.skipped.map(({ name }: { name: string }) => name))
  for (const receipt of report.receipts) {
    for (const scenario of receipt.scenarios ?? []) expect(skipped).not.toContain(scenario.name)
  }
  expect(report.evidence.filter(({ status }: { status: string }) => status === "passed")).toEqual(
    [],
  )
  expect(report.unverified.map(({ reason }: { reason: string }) => reason)).toContain("skipped")
  expect(report.chromeOnly).toBeUndefined()
}, 120_000)

test("installed scenarios are reported as Chrome only, not skipped or failed", () => {
  using project = agentProject()
  const file = join(project.path, "lapel.tests.ts")
  const catalog = readFileSync(file, "utf8")
  writeFileSync(
    file,
    `import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Panel } from "./src/Resources.ts"
${catalog.replace(
  "...browser,",
  `...browser,
  BrowserTest.scenario("Installed", {
    source: import.meta.url,
    target: Panel,
    installation: { network: "offline", origins: ["https://fixture.test"] },
    uses: { popup: BrowserTest.Popup },
    run: ({ popup }) => Effect.andThen(popup.open(Panel), popup.close()),
  }),`,
)}`,
  )
  const report = verify(project.path, "--target", "firefox", "--clean", "--local")
  expect(report).toMatchObject({ ok: true, status: "partial" })
  expect(report.chromeOnly).toEqual([expect.objectContaining({ name: "Installed" })])
  expect(report.skipped.map(({ name }: { name: string }) => name)).not.toContain("Installed")
}, 120_000)

test("Safari offline is reported as unavailable with a next step", () => {
  using project = agentProject()
  const report = verify(project.path, "--target", "safari", "--clean", "--offline")
  expect(report).toMatchObject({ ok: false, status: "blocked" })
  expect(report.diagnostics).toMatchObject([{ code: "VerifyOfflineUnavailable", target: "safari" }])
  expect(report.diagnostics[0].next).toContain("--local")
}, 120_000)

test("a group with a skipped case only speaks for the cases that ran", () => {
  const group = ["First", "Skipped", "Last"].map((name): TestRef => ({
    id: "Panel",
    layer: "browser",
    file: "cases.ts",
    name,
  }))
  const [first, , last] = group
  if (!first || !last) throw new Error("Missing test fixture")
  const receipt: TestReceipt = {
    revision: "revision",
    stale: false,
    id: "Panel",
    layer: "browser",
    attempted: 3,
    passed: 1,
    failed: 2,
    failedCases: [2, 3],
  }
  expect(ranCases(receipt, group, new Set([first, last]))).toMatchObject({
    attempted: 2,
    passed: 1,
    failed: 1,
    failedCases: [2],
  })
})
