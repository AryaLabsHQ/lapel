import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { agentProject, events } from "./agent-project.ts"

const iterations = Number(process.argv[2] ?? 3)
assert.ok(Number.isSafeInteger(iterations) && iterations > 0, "Expected a positive trial count")
using project = agentProject()
const cwd = project.path
const cli = resolve(import.meta.dir, "../node_modules/.bin/lapel")
const entry = join(cwd, "extension.ts")
const source = readFileSync(entry, "utf8")
const id = "Panel/CopyPage"
const samples: Record<string, number[]> = {}

function record(name: string, start: number) {
  samples[name] ??= []
  samples[name].push(Math.round(performance.now() - start))
}

function measure(name: string, ...args: string[]) {
  const start = performance.now()
  const result = Bun.spawnSync([process.execPath, cli, ...args, "--json"], { cwd, timeout: 60000 })
  record(name, start)
  const blocked = name === "clean" && process.platform !== "linux"
  assert.equal(result.exitCode, blocked ? 1 : 0, `${name}: ${result.stdout.toString()}`)
  const report = JSON.parse(result.stdout.toString())
  assert.equal(report.ok, !blocked)
  if (blocked) {
    assert.equal(report.status, "blocked")
    assert.ok(report.diagnostics.some(({ code }: { code: string }) => code === "VerifyBlocked"))
  }
  assert.equal(report.command, args[0])
  return report
}

measure("api", "api", "Browser.ContentScript")
measure("inspect", "inspect")
const start = performance.now()
const dev = Bun.spawn([process.execPath, cli, "dev", "--headless", "--json"], {
  cwd,
  stdout: "pipe",
  stderr: "inherit",
})
const deadline = setTimeout(() => dev.kill("SIGTERM"), 60000 + iterations * 30000)
try {
  const loads = events(dev.stdout)
  const first = (await loads.next()).value
  record("devStart", start)
  assert.equal(first.event, "loaded")
  assert.equal(first.loaded, first.source)
  assert.equal(measure("baseline", "check", "--changed").revision, first.loaded)
  let revision = first.loaded
  for (let trial = 1; trial <= iterations; trial++) {
    const before = performance.now()
    const edit = source.replace("Markdown It", `Markdown It ${trial}`)
    assert.notEqual(source, edit)
    writeFileSync(entry, edit)
    const reload = (await loads.next()).value
    record("editToReload", before)
    assert.equal(reload.event, "reloaded")
    assert.equal(reload.extensionId, first.extensionId)
    assert.equal(reload.loaded, reload.source)
    assert.notEqual(reload.loaded, revision)
    const check = measure("changed", "check", "--changed")
    assert.equal(check.planOrigin, "dev")
    assert.deepEqual(check.changed, ["extension.ts"])
    const noChange = measure("unchanged", "check", "--changed")
    assert.equal(noChange.planOrigin, "dev")
    assert.deepEqual(noChange.changed, [])
    assert.equal(check.baseline, revision)
    revision = reload.loaded
    assert.equal(check.revision, revision)
    assert.equal(check.session.loaded, revision)
    const primed = measure("inspectPrime", "inspect")
    assert.equal(primed.revision, revision)
    assert.deepEqual(measure("inspectRepeat", "inspect"), primed)
    for (const layer of ["story", "scene", "play", "toolbar"]) {
      const result = measure(layer, "test", "--id", id, "--layer", layer)
      assert.equal(result.revision, revision)
      assert.equal(result.layer, layer)
      assert.ok(result.passed > 0)
    }
    const trace = measure("trace", "trace", "--last")
    assert.equal(trace.revision, revision)
    assert.equal(trace.stale, false)
  }
  const planned = measure("plan", "verify", "--clean", "--plan")
  assert.equal(planned.revision, revision)
  assert.equal(planned.status, "planned")
  assert.equal(planned.receipts.length, 0)
  const verified = measure("clean", "verify", "--clean")
  assert.equal(verified.catalogSha256, planned.catalogSha256)
  assert.equal(verified.target, "chrome")
  assert.equal(verified.revision, revision)
  assert.equal(verified.checks.scenarios, process.platform === "linux" ? "passed" : "blocked")
  assert.equal(verified.checks.chrome, "passed")
  console.log(
    JSON.stringify(
      {
        bun: Bun.version,
        platform: process.platform,
        arch: process.arch,
        iterations,
        revision,
        checks: verified.checks,
        verification: verified.status,
        native: verified.browser.native,
        sha256: verified.artifact.sha256,
        milliseconds: samples,
      },
      null,
      2,
    ),
  )
} finally {
  clearTimeout(deadline)
  dev.kill("SIGTERM")
  await dev.exited
}
