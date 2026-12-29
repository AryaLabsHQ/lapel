import assert from "node:assert/strict"
import { join, resolve } from "node:path"

// Needs a local Docker engine. The run removes its own project image and keeps the environment.
const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")
const result = Bun.spawnSync(
  [process.execPath, cli, "verify", "--offline", "--target", "firefox", "--clean", "--json"],
  { cwd: join(root, "examples/markdown-it"), timeout: 1_500_000 },
)
const output = `${result.stdout}${result.stderr}`
assert.equal(result.exitCode, 0, output)
const report = JSON.parse(result.stdout.toString())
assert.equal(report.status, "passed", output)
assert.deepEqual(report.browser, { target: "firefox", version: "162.0.2", native: true })
assert.ok(report.receipts.length > 0)
for (const receipt of report.receipts) assert.equal(receipt.status, "passed", output)
assert.ok(
  report.evidence.some(({ grade }: { grade: string }) => grade === "native-input"),
  output,
)
console.log("Offline Firefox passed the ordinary scenarios with native input")
