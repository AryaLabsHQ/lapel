import assert from "node:assert/strict"
import { dirname } from "node:path"
import { Schema } from "effect"

const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const passed = Schema.Literal("passed")
const scenario = Schema.Struct({
  name: Schema.String,
  status: passed,
  steps: Schema.Array(
    Schema.Struct({
      op: Schema.String,
      mode: Schema.Literals(["native", "browser", "fixture"]),
      resource: Schema.optionalKey(Schema.String),
    }),
  ),
})
const verification = Schema.Struct({
  ok: Schema.Literal(true),
  status: passed,
  clean: Schema.Literal(true),
  stale: Schema.Literal(false),
  target: Schema.String,
  browser: Schema.Struct({
    target: Schema.String,
    version: Schema.NonEmptyString,
    native: Schema.Literal(true),
  }),
  revision: hash,
  catalogSha256: hash,
  artifact: Schema.Struct({ sha256: hash }),
  receipts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      layer: Schema.String,
      status: passed,
      proof: Schema.JsonObject,
      scenarios: Schema.optionalKey(Schema.Array(scenario)),
    }),
  ),
  evidence: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      required: Schema.String,
      status: passed,
      grade: Schema.String,
    }),
  ),
})

// Require each behavior independently of the tests the CLI happened to discover.
const triggers = [
  ["copy-as-markdown", "keyboard.press", ["CopyShortcut"]],
  ["copy-page-as-markdown", "menu.choose", ["CopyPageMenu", "CopyFrame"]],
  ["copy-selection-as-markdown", "menu.choose", ["CopySelection"]],
  ["Panel", "popup.open", ["CopyPopup", "PickElement", "NavigatePicker"]],
] as const

export function assertNativeVerification(input: unknown, target: "chrome" | "firefox") {
  const report = Schema.decodeUnknownSync(verification)(input)
  assert.equal(report.target, target)
  assert.equal(report.browser.target, target)
  for (const [id, required, names] of triggers) {
    const receipt = report.receipts.find((row) => row.id === id && row.layer === "browser")
    assert.ok(receipt?.scenarios, `Missing browser receipt for ${id}`)
    assert.deepEqual(receipt.proof, {
      target,
      browserVersion: report.browser.version,
      revision: report.revision,
      catalogSha256: report.catalogSha256,
      artifactSha256: report.artifact.sha256,
      base: null,
    })
    const evidence = report.evidence.find((row) => row.id === id && row.required === required)
    assert.ok(evidence, `No ${required} evidence for ${id}`)
    for (const name of names) {
      const item: typeof scenario.Type | undefined = receipt.scenarios.find(
        (row) => row.name === name,
      )
      assert.ok(item, `Missing scenario ${name}`)
      const trigger = item.steps.findIndex((step) => step.op === required && step.resource === id)
      assert.ok(trigger >= 0, `Missing ${required} for ${name}`)
      if (required === "popup.open" && item.steps[trigger]?.mode === "browser") {
        assert.equal(evidence.grade, "browser-triggered")
      } else {
        assert.equal(item.steps[trigger]?.mode, "native")
        assert.equal(evidence.grade, "native-input")
      }
      const after = item.steps.slice(trigger + 1)
      assert.ok(
        after.some((step) => step.op === "clipboard.expectText" && step.mode === "native"),
        name,
      )
      assert.ok(
        after.some((step) => step.op === "storage.expectFields" && step.mode === "browser"),
        name,
      )
    }
  }
  return report
}

if (import.meta.main) {
  const target = process.argv[2]
  assert.ok(target === "chrome" || target === "firefox")
  const result = Bun.spawnSync(
    [process.execPath, "lapel", "verify", "--clean", "--json", "--target", target],
    {
      cwd: dirname(import.meta.dir),
    },
  )
  const output = result.stdout.toString()
  assert.equal(result.exitCode, 0, output + result.stderr.toString())
  assertNativeVerification(JSON.parse(output), target)
  console.log(output.trim())
}
