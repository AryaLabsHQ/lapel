import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { sessionStatus } from "../../packages/lapel/src/cli/dev/client.ts"
import type { Diagnostic } from "../../packages/lapel/src/cli/protocol.ts"
import { agentProject, events } from "../agent-project.ts"

assert.ok(
  process.platform === "darwin" &&
    process.env.LAPEL_TEST_SAFARI === "1" &&
    Bun.spawnSync(["/usr/sbin/sysctl", "-n", "hw.model"])
      .stdout.toString()
      .startsWith("VirtualMac"),
  "Run only in a disposable macOS guest with LAPEL_TEST_SAFARI=1",
)

using project = agentProject()
const cwd = project.path
const entry = join(cwd, "extension.ts")
const cli = resolve(import.meta.dir, "../../node_modules/.bin/lapel")
const flags = ["--target", "safari", "--json"]
const requireWorker = process.env.LAPEL_TEST_SAFARI_TRACE === "1"

async function observeWorker(revision: string) {
  const deadline = performance.now() + 8_000
  for (;;) {
    const session = await sessionStatus(entry, "safari")
    assert.ok(session, "Safari dev session ended while waiting for the worker")
    const current = session.contexts.some((c) => c.host === "worker" && c.revision === revision)
    if (current || !requireWorker || performance.now() >= deadline) {
      console.log("Safari trace contexts", JSON.stringify(session.contexts))
      if (requireWorker) assert.ok(current, `No authenticated Safari worker for ${revision}`)
      return
    }
    await Bun.sleep(100)
  }
}

function run(exit: number, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, cli, ...args, ...flags], {
    cwd,
    timeout: 90_000,
  })
  assert.equal(result.exitCode, exit, `Unexpected exit status for ${args.join(" ")}`)
  const report = JSON.parse(result.stdout.toString())
  assert.equal(report.target, "safari")
  assert.equal(report.ok, exit === 0)
  return report
}

// Installation is real. No automated action below should ever claim to
// exercise a toolbar, use the guest clipboard or send shortcuts.
const report = run(1, "verify", "--clean")
// Both a missing driver and unsupported interactions produce a blocked report.
// Keep guest diagnostics useful without copying paths, logs or session data.
const installation = JSON.stringify({
  status: report.status,
  safari: report.checks?.safari,
  version: report.browser?.version ?? null,
  diagnostics: report.diagnostics?.map(({ phase, code }: Diagnostic["fields"]) => ({
    phase,
    code,
  })),
})
assert.equal(report.status, "blocked", installation)
assert.equal(report.stale, false, installation)
assert.equal(report.checks?.safari, "passed", `Safari installation failed. ${installation}`)
assert.equal(report.browser?.target, "safari", installation)
assert.ok(
  Number.parseInt(report.browser?.version, 10) >= 27,
  `Expected Safari 27+. ${installation}`,
)
assert.equal(report.browser.native, false)
assert.ok(report.receipts.length > 0)
const observed = new Set<string>()
for (const receipt of report.receipts) {
  assert.deepEqual(receipt.proof, {
    target: "safari",
    browserVersion: report.browser.version,
    revision: report.revision,
    catalogSha256: report.catalogSha256,
    artifactSha256: report.artifact.sha256,
    base: null,
  })
  observed.add(receipt.layer)
  const blocked = receipt.layer === "browser" || receipt.layer === "toolbar"
  assert.equal(receipt.status, blocked ? "blocked" : "passed")
  assert.equal(receipt.grade, blocked ? "not-run" : "simulated")
  if (blocked) assert.equal(receipt.passed, 0)
  for (const scenario of receipt.scenarios ?? []) {
    assert.equal(scenario.status, "blocked")
    assert.deepEqual(scenario.steps, [])
  }
}
assert.deepEqual(observed, new Set(["story", "scene", "play", "toolbar", "browser"]))
assert.equal(report.evidence.length, 4)
for (const item of report.evidence) assert.equal(item.status, "blocked")
console.log(`Safari ${report.browser.version} installed production ZIP ${report.artifact.sha256}`)

const dev = Bun.spawn([process.execPath, cli, "dev", ...flags], {
  cwd,
  stdout: "pipe",
  stderr: "inherit",
  timeout: 90_000,
})
try {
  const loads = events(dev.stdout)
  const loaded = (await loads.next()).value
  assert.equal(loaded.target, "safari")
  assert.equal(loaded.event, "loaded")
  assert.equal(loaded.stale, false)
  assert.equal(loaded.loaded, report.revision)
  assert.ok(loaded.extensionId)
  const check = run(0, "check", "--changed")
  assert.equal(check.planOrigin, "dev")
  assert.equal(check.session.loaded, loaded.loaded)
  await observeWorker(loaded.loaded)
  const edit = readFileSync(entry, "utf8").replace("Markdown It", "Markdown It Reloaded")
  assert.ok(edit.includes("Markdown It Reloaded"))
  writeFileSync(entry, edit)
  const reload = (await loads.next()).value
  assert.equal(reload.event, "reloaded")
  assert.ok(reload.extensionId)
  assert.equal(reload.stale, false)
  assert.equal(reload.loaded, reload.source)
  assert.equal(reload.loaded, reload.built)
  assert.notEqual(reload.loaded, loaded.loaded)
  assert.notEqual(reload.artifactSha256, loaded.artifactSha256)
  const local = run(0, "test", "--id", "Panel/OpenShortcuts", "--layer", "play")
  assert.equal(local.revision, reload.loaded)
  assert.equal(local.passed, 1)
  const toolbar = run(1, "test", "--id", "Panel/CopyPage", "--layer", "toolbar")
  assert.equal(toolbar.code, "LAPEL_SAFARI_TOOLBAR")
  await observeWorker(reload.loaded)
  const trace = run(1, "trace", "--last")
  if (requireWorker) assert.equal(trace.code, "LAPEL_TRACE_EMPTY")
  else assert.ok(["LAPEL_TRACE_EMPTY", "LAPEL_SAFARI_TRACE_UNAVAILABLE"].includes(trace.code))
  console.log(`Safari reloaded ${reload.loaded}, trace status ${trace.code}`)
} finally {
  if (dev.exitCode === null && dev.signalCode === null) dev.kill("SIGTERM")
  await dev.exited
}
assert.equal(await sessionStatus(entry, "safari"), null)
