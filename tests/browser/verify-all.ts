import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { assertNativeVerification } from "../../examples/markdown-it/test/native.ts"

// Run only on an agentProject copy in the offline dual-browser image. Its
// private repository provides a real, immutable baseline with no Git remote.
export function verifyBoth(cwd: string, cli: string) {
  assert.equal(existsSync(join(cwd, ".git")), false)
  function git(...args: string[]) {
    const child = Bun.spawnSync(
      ["git", "-c", "user.name=Lapel", "-c", "user.email=test@lapel.example", ...args],
      {
        cwd,
        env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
      },
    )
    assert.equal(child.exitCode, 0, child.stderr.toString())
    return child.stdout.toString().trim()
  }
  git("init", "-q")
  git("add", "extension.ts", "lapel.tests.ts", "package.json", "src", "test", "public")
  if (existsSync(join(cwd, "tsconfig.json"))) git("add", "tsconfig.json")
  git("commit", "-qm", "test: seed Markdown It fixture")
  const commit = git("rev-parse", "HEAD")
  function verify(...flags: string[]) {
    const child = Bun.spawnSync([process.execPath, cli, "verify", "--all", "--json", ...flags], {
      cwd,
    })
    const output = child.stdout.toString()
    assert.equal(child.exitCode, 0, output + child.stderr.toString())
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
  const clean = verify("--clean")
  assertNativeVerification(clean.results[0], "chrome")
  assertNativeVerification(clean.results[1], "firefox")
  assert.notEqual(clean.results[0].artifact.sha256, clean.results[1].artifact.sha256)
  const entry = join(cwd, "extension.ts")
  const source = readFileSync(entry, "utf8")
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
