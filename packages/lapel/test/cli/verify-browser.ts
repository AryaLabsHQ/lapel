import assert from "node:assert/strict"
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { agentProject } from "../../../../tests/agent-project.ts"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

function run(cwd: string, status: number, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, cli, ...args], { cwd })
  const output = result.stdout.toString()
  assert.equal(result.exitCode, status, output + result.stderr.toString())
  return output.trim()
}
function verify(cwd: string, status = 0) {
  return JSON.parse(run(cwd, status, "verify", "--clean", "--json"))
}

using starter = mkdtempDisposableSync(join(root, ".lapel-starter-"))
run(starter.path, 0, "create", ".")
mkdirSync(join(starter.path, "dist"))
const stale = join(starter.path, "dist/manifest.json")
writeFileSync(stale, "unrecognized user output")
const staleZip = join(starter.path, "dist-bad.zip")
writeFileSync(staleZip, "unrecognized ZIP")
const result = verify(starter.path)
assert.equal(result.ok, true)
assert.equal(result.stale, false)
assert.equal(result.checks.typecheck, "passed")
assert.equal(result.checks.chrome, "passed")
assert.equal(result.checks.scenarios, "skipped-no-scenarios")
assert.deepEqual(result.receipts, [])
assert.equal(readFileSync(stale, "utf8"), "unrecognized user output")
assert.equal(readFileSync(staleZip, "utf8"), "unrecognized ZIP")
const path = run(starter.path, 0, "zip", "--outdir", "independent").replace(/^Packaged /, "")
assert.equal(
  result.artifact.sha256,
  new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex"),
)
console.log(
  "Clean Chrome accepted a fresh starter ZIP, preserving stale output and reporting zero tests",
)

using example = agentProject()
const checked = verify(example.path)
assert.equal(checked.ok, true)
assert.equal(checked.checks.chrome, "passed")
assert.equal(checked.checks.scenarios, "passed")
assert.ok(checked.receipts.some((receipt: { layer: string }) => receipt.layer === "chrome"))
for (const receipt of checked.receipts) {
  assert.equal(receipt.revision, checked.revision)
  assert.ok(receipt.attempted > 0)
  assert.equal(receipt.passed, receipt.attempted)
}
console.log("Clean Markdown It ZIP passed the registered scenarios, including Chrome")

writeFileSync(
  join(example.path, "lapel.tests.ts"),
  `
  import { Effect } from "effect"
  import { story } from "lapel/testing"
  export default [story("Panel/CopyPage", import.meta.url, Effect.die("CANARY"))]
`,
)
const failed = verify(example.path, 1)
assert.equal(failed.ok, false)
assert.equal(failed.checks.scenarios, "failed")
assert.equal(failed.receipts[0].failed, 1)
assert.ok(!JSON.stringify(failed).includes("CANARY"))
console.log("A failed scenario rejected the clean package without printing its cause")

writeFileSync(
  join(example.path, "lapel.tests.ts"),
  `
  import { writeFileSync } from "node:fs"
  import { Effect } from "effect"
  import { story } from "lapel/testing"
  export default [
    story("Panel/CopyPage", import.meta.url, Effect.void),
    story("Panel/CopyPage", import.meta.url, Effect.sync(() => {
      writeFileSync(new URL("./edited.ts", import.meta.url), "export {}", {flag:"wx"})
    })),
  ]
`,
)
const edited = verify(example.path, 1)
assert.equal(edited.stale, true)
assert.equal(edited.receipts.length, 1)
assert.equal(edited.receipts[0].stale, true)
assert.equal(edited.receipts[0].attempted, 2)
assert.equal(edited.receipts[0].passed, 2)
console.log("An edit during a grouped test invalidated the verification and its receipt")
