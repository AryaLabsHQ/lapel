import assert from "node:assert/strict"
import {
  copyFileSync,
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assertNativeVerification } from "../../examples/markdown-it/test/native.ts"
import type { TestReceipt } from "../../packages/lapel/src/cli/tests.ts"
import { agentProject, commitFixture } from "../agent-project.ts"

// Keep the example intact for this check. Linux must preserve both real
// results and the reason it cannot install the third browser's archive.
function verifyMatrix(cwd: string, cli: string) {
  const result = Bun.spawnSync([process.execPath, cli, "verify", "--all", "--clean", "--json"], {
    cwd,
  })
  assert.equal(result.exitCode, 1, result.stderr.toString())
  const report = JSON.parse(result.stdout.toString())
  assert.equal(report.ok, false)
  assert.equal(report.status, "blocked")
  assert.equal(report.stale, false)
  assert.deepEqual(report.targets, ["chrome", "firefox", "safari"])
  assert.equal(report.results.length, 3)
  const [chrome, firefox, safari] = report.results
  assertNativeVerification(chrome, "chrome")
  assertNativeVerification(firefox, "firefox")
  for (const item of report.results) assert.equal(item.revision, report.revision)
  assert.equal(safari.target, "safari")
  assert.equal(safari.status, "blocked")
  assert.equal(safari.checks.archive, "passed")
  assert.equal(safari.checks.catalog, "passed")
  assert.equal(safari.checks.safari, "blocked")
  assert.equal(safari.checks.scenarios, "not-run")
  assert.equal(safari.browser, null)
  assert.deepEqual(safari.receipts, [])
  assert.deepEqual(
    safari.diagnostics.map(({ code }: { code: string }) => code),
    ["LAPEL_DRIVER_UNAVAILABLE", "VerifySafariFrameMenu"],
  )
  console.log("Linux verified Chrome and Firefox and reported Safari unavailable")
}

// Run only on an agentProject copy in the offline dual-browser image. Its
// private repository provides a real, immutable baseline with no Git remote.
export function verifyBoth(project: ReturnType<typeof agentProject>, cli: string) {
  const cwd = project.path
  verifyMatrix(cwd, cli)
  // Exercise a fully passing local matrix and a Git-relative change against
  // just the two browsers installed on this runner.
  const entry = join(cwd, "extension.ts")
  const original = readFileSync(entry, "utf8")
  const source = original
    .replace('import * as Safari from "@lapeljs/core/safari"', "")
    .replace("Safari.Target(),", "")
  assert.notEqual(source, original)
  writeFileSync(entry, source)
  const lockfile = join(import.meta.dir, "../../bun.lock")
  copyFileSync(lockfile, join(cwd, "bun.lock"))
  const commit = commitFixture(
    project,
    "extension.ts",
    "lapel.tests.ts",
    "package.json",
    "bun.lock",
    "src",
    "test",
    "public",
    ...(existsSync(join(cwd, "tsconfig.json")) ? ["tsconfig.json"] : []),
  )
  function verify(...flags: string[]) {
    const child = Bun.spawnSync([process.execPath, cli, "verify", "--all", "--json", ...flags], {
      cwd,
    })
    const output = child.stdout.toString()
    if (child.exitCode !== 0) {
      const failure = JSON.parse(output)
      assert.fail(
        JSON.stringify({
          diagnostics: failure.diagnostics,
          results: failure.results?.map(
            (item: {
              target: string
              diagnostics: unknown
              status: string
              receipts: readonly TestReceipt[]
            }) => ({
              target: item.target,
              status: item.status,
              diagnostics: item.diagnostics,
              failures: item.receipts?.flatMap((receipt) => receipt.failures ?? []),
            }),
          ),
        }) + child.stderr.toString(),
      )
    }
    const report = JSON.parse(output)
    assert.equal(report.ok, true)
    assert.equal(report.stale, false)
    assert.deepEqual(report.targets, ["chrome", "firefox"])
    assert.equal(report.results.length, 2)
    for (const [i, item] of report.results.entries()) {
      assert.equal(item.revision, report.revision)
      assert.equal(item.target, report.targets[i])
      assert.equal(item.plan.target, item.target)
      if (item.plan.base) assert.equal(item.plan.base.commit, commit)
    }
    return report
  }
  const clean = verify()
  assert.equal(clean.clean, true)
  assertNativeVerification(clean.results[0], "chrome")
  assertNativeVerification(clean.results[1], "firefox")
  assert.notEqual(clean.results[0].artifact.sha256, clean.results[1].artifact.sha256)

  // In the offline image, run the real adapter protocol on a second prepared
  // copy with no Git history or cached graph. Never point at a host display.
  using worker = agentProject()
  copyFileSync(entry, join(worker.path, "extension.ts"))
  copyFileSync(lockfile, join(worker.path, "bun.lock"))
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-adapter-"))
  const adapter = join(temp.path, "adapter")
  writeFileSync(
    adapter,
    `#!/bin/sh
set -eu
export PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/bun
export PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
export LAPEL_TEST_NO_SANDBOX=1 LAPEL_FIREFOX_NATIVE=1
cd '${worker.path}'
cat > '${temp.path}/job'
exec '${process.execPath}' '${cli}' verify-runner < '${temp.path}/job'
`,
    { mode: 0o700 },
  )
  const routed = verify("--runner", adapter)
  for (const [index, target] of (["chrome", "firefox"] as const).entries()) {
    const item = routed.results[index]
    const direct = clean.results[index]
    assertNativeVerification(item, target)
    assert.equal(item.runner.platform, "linux")
    assert.equal(
      item.runner.toolchain.lockfileSha256,
      Bun.SHA256.hash(readFileSync(lockfile), "hex"),
    )
    assert.deepEqual(item.browser, direct.browser)
    assert.deepEqual(item.artifact, direct.artifact)
    assert.deepEqual(item.evidence, direct.evidence)
    assert.deepEqual(item.receipts, direct.receipts)
    console.log(`Verified ${target} runner against the direct ZIP and receipts on ${item.revision}`)
  }

  // The real worker must identify a mismatched input without performing the
  // browser actions or returning source content, receipts or project logs.
  const job = JSON.parse(readFileSync(join(temp.path, "job"), "utf8"))
  const other = "0".repeat(64)
  for (const [field, edit] of [
    ["revision", { revision: other }],
    ["declarations", { declarations: other }],
    ["bun", { toolchain: { ...job.toolchain, bun: "0.0.0" } }],
    ["lapel", { toolchain: { ...job.toolchain, lapelSha256: other } }],
    ["lockfile", { toolchain: { ...job.toolchain, lockfileSha256: null } }],
    ["inspection", { inspectionSha256: other }],
    ["archive", { artifactSha256: other }],
  ] as const) {
    const request = { ...job, ...edit, id: crypto.randomUUID() }
    const result = Bun.spawnSync([process.execPath, cli, "verify-runner"], {
      cwd: worker.path,
      stdin: Buffer.from(JSON.stringify(request)),
    })
    assert.equal(result.exitCode, 0)
    assert.equal(result.stderr.length, 0)
    assert.deepEqual(JSON.parse(result.stdout.toString()), { job: request, status: "stale", field })
  }
  console.log("Isolated worker identified all seven input mismatches")
  const edit = source.replace("Markdown It", "Markdown It (matrix)")
  assert.notEqual(edit, source)
  try {
    writeFileSync(entry, edit)
    const args = ["--changed", "--base", "HEAD"]
    const planned = verify(...args, "--plan")
    assert.equal(planned.status, "planned")
    assert.notEqual(planned.revision, clean.revision)
    const changed = verify(...args)
    assert.equal(changed.status, "passed")
    assert.equal(changed.revision, planned.revision)
    for (const [index, item] of changed.results.entries()) {
      const previous = clean.results[index]
      const plan = planned.results[index]
      assert.equal(plan.browser, null)
      assert.deepEqual(plan.receipts, [])
      assert.deepEqual(plan.plan, item.plan)
      assert.equal(item.plan.base.revision, clean.revision)
      assert.equal(item.plan.base.graph, "known")
      assert.deepEqual(item.plan.changed, ["extension.ts"])
      assert.equal(item.browser.target, item.target)
      assert.notEqual(item.artifact.sha256, previous.artifact.sha256)
      assert.ok(item.receipts.length > 0)
      for (const receipt of item.receipts) {
        assert.equal(receipt.status, "passed")
        assert.equal(receipt.proof.target, item.target)
        assert.equal(receipt.proof.artifactSha256, item.artifact.sha256)
        assert.deepEqual(receipt.proof.base, item.plan.base)
      }
    }
    console.log(`Both browsers verified the same change from ${commit} on ${changed.revision}`)
  } finally {
    writeFileSync(entry, source)
  }
  return clean.results[1]
}

// A displayless toolbar must not erase an earlier failure or suppress later tests.
export function verifyDisplayless(cli: string) {
  using project = agentProject()
  const cwd = project.path
  const file = join(cwd, "lapel.tests.ts")
  const source = readFileSync(file, "utf8")
  writeFileSync(
    file,
    `
    import { Effect } from "effect"
    ${source.replace("export default [", 'export default [forTargets(["firefox"],story(id,source,Effect.fail("broken"))),')}
  `,
  )
  const env = { ...process.env, LAPEL_FIREFOX_NATIVE: "0" }
  const child = Bun.spawnSync([process.execPath, cli, "verify", "--all", "--clean", "--json"], {
    cwd,
    env,
  })
  assert.equal(child.exitCode, 1, child.stderr.toString())
  const report = JSON.parse(child.stdout.toString())
  const [chrome, firefox] = report.results
  assert.equal(report.status, "failed")
  assert.equal(chrome.status, "passed")
  assert.equal(firefox.status, "failed")
  assert.equal(firefox.browser.native, false)
  const outcome = (layer: string, id = "Panel/CopyPage") =>
    firefox.receipts.find(
      (item: { layer: string; id: string }) => item.layer === layer && item.id === id,
    )
  assert.equal(outcome("story").status, "failed")
  const blocked = outcome("toolbar")
  assert.equal(blocked.status, "blocked")
  assert.equal(blocked.grade, "not-run")
  assert.equal(blocked.attempted, 0)
  assert.equal(outcome("play", "Panel/StartPicker").status, "passed")
  assert.equal(outcome("browser", "copy-as-markdown").status, "blocked")
  assert.equal(firefox.evidence.length, firefox.required.length)
  assert.ok(firefox.evidence.length > 0)
  assert.ok(firefox.evidence.every((item: { status: string }) => item.status === "blocked"))
  assert.ok(
    firefox.diagnostics.some(
      (item: { code: string; next: string }) =>
        item.code === "VerifyBlocked" && item.next.includes("LAPEL_FIREFOX_NATIVE=1"),
    ),
  )
  console.log("Displayless Firefox kept failed, blocked and passed groups in the same report")
}
