import assert from "node:assert/strict"
import { cpSync, mkdtempDisposableSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { requireOffline } from "../../../packages/lapel/src/cli/installed-scenario.ts"
import type { verify } from "../../../packages/lapel/src/cli/verify.ts"
import type { VisualReceipt } from "../../../packages/lapel/src/cli/visual-protocol.ts"

requireOffline("chrome")
const root = resolve(import.meta.dir, "../../..")
const cli = join(root, "node_modules/.bin/lapel")
using scratch = mkdtempDisposableSync(join(root, ".lapel-experience-"))
const cwd = join(scratch.path, "notebook")
const reference = join(scratch.path, "reference")
const current = join(scratch.path, "current")
cpSync(join(import.meta.dir, "experience"), cwd, { recursive: true })
cpSync(join(import.meta.dir, "fixture/tsconfig.json"), join(cwd, "tsconfig.json"))

function run(compare: boolean): Awaited<ReturnType<typeof verify>> {
  const result = Bun.spawnSync([process.execPath, cli, "verify", "--clean", "--json"], {
    cwd,
    env: {
      ...process.env,
      LAPEL_ARTIFACTS: compare ? current : reference,
      ...(compare && {
        LAPEL_COMPARE: "1",
        LAPEL_BASELINES: reference,
        LAPEL_CAPTURE_FAILURES: "1",
      }),
    },
    timeout: 60_000,
  })
  const output = result.stdout.toString()
  const log = output + result.stderr
  for (const value of [
    "PRIVATE_",
    "privateDraft",
    "privateOwner",
    "#root",
    "main p",
    "iVBORw0KGgo",
    scratch.path,
  ])
    assert(!log.includes(value), "The CLI disclosed private fixture data")
  assert.equal(result.exitCode, compare ? 1 : 0, log)
  return JSON.parse(output)
}

function digest(directory: string, id: string) {
  const png = readFileSync(join(directory, `${id}.png`))
  assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a")
  return new Bun.CryptoHasher("sha256").update(png).digest("hex")
}

const captured = run(false)
assert.equal(captured.status, "passed")
const command = captured.evidence.find(({ id }) => id === "Panel/Save")
assert.deepEqual(command, {
  id: "Panel/Save",
  required: "popup.command",
  status: "passed",
  scenario: "Reference",
  grade: "browser-triggered",
  trigger: "popup.control",
  input: "click",
  outcome: "popup.control",
  assertion: "expectText",
})
const steps = captured.receipts[0]?.scenarios?.[0]?.steps
assert(steps)
assert(steps.some((step) => step.op === "page.control" && step.control === "expectText"))
for (const id of ["draft", "saved"]) {
  const referenceImage: VisualReceipt | undefined = steps.find(
    (step) => step.visual?.id === id,
  )?.visual
  assert(referenceImage?.persisted)
  assert.deepEqual([referenceImage.width, referenceImage.height], [200, 32])
  assert.equal(referenceImage.sha256, digest(reference, id))
}
assert.notEqual(digest(reference, "draft"), digest(reference, "saved"))

// Reopen the same extension in fresh profiles. A failed comparison must preserve
// the actual PNG and the successful sibling's independently graded command.
const checked = run(true)
assert.equal(checked.status, "failed")
const [receipt] = checked.receipts
const scenarios = receipt?.scenarios
assert(scenarios)
assert.deepEqual(
  scenarios.map(({ name, status, failedStep }) => [name, status, failedStep]),
  [
    ["Compare", "passed", undefined],
    ["Mismatch", "failed", "popup.control"],
    ["Preview", "failed", "assertion"],
    ["Synthetic", "failed", "assertion"],
    ["Unchanged", "failed", "assertion"],
    ["Measure", "failed", "popup.control"],
  ],
)
const commands = checked.evidence.filter(({ id }) => id === "Panel/Save")
assert.deepEqual(
  commands.filter(({ status }) => status === "passed"),
  [
    {
      id: "Panel/Save",
      required: "popup.command",
      status: "passed",
      scenario: "Compare",
      grade: "browser-triggered",
      trigger: "popup.control",
      input: "press",
      outcome: "storage.expectAll",
    },
  ],
)
const [compare, mismatch, preview, synthetic, unchanged] = scenarios
assert(compare && mismatch && preview && synthetic && unchanged)
const matched = compare.steps.find((step) => step.control === "expectScreenshot")?.visual
assert(matched?.matched && matched.diffPixels === 0)
assert.equal(matched.baselineSha256, digest(reference, "saved"))
assert.equal(matched.sha256, digest(current, "saved"))
const failed = mismatch.steps.at(-1)
assert.equal(failed?.control, "expectScreenshot")
const failure = receipt.failures?.find((item) => item.case === 2)
assert.equal(failure?.category, "mismatch")
assert.equal(failure?.stepIndex, mismatch.steps.length)
assert.equal(failure?.control, "expectScreenshot")
assert.equal(failure?.locator, "selector")
const measured = receipt.failures?.find((item) => item.case === 6)
assert.equal(measured?.category, "mismatch")
assert.equal(measured?.control, "expectSize")
assert.deepEqual(measured?.measurement, { kind: "width", expected: 281, actual: 280 })
assert.deepEqual(measured?.viewport, { width: 280, height: 140 })
assert(measured?.visual?.persisted)
assert.equal(measured.visual.sha256, digest(current, measured.visual.id))
assert.equal(measured.visual.width, 280)
assert.equal(measured.visual.height, 140)
assert(measured.line)
assert.equal(failure?.visual, undefined)
const image = failed?.visual
assert(image?.matched === false && (image.diffPixels ?? 0) > 0)
assert.equal(image.baselineSha256, digest(reference, "draft"))
assert.equal(image.sha256, digest(current, "draft"))
assert.notEqual(image.sha256, image.baselineSha256)
assert(preview.steps.some((step) => step.resource === "Panel/Save"))
assert(preview.steps.some((step) => step.control === "endPreview"))
assert(synthetic.steps.some((step) => step.op === "popup.click" && step.mechanism === "fixture"))
assert(synthetic.steps.some((step) => step.op === "storage.expectAll" && step.changed))
assert(unchanged.steps.some((step) => step.resource === "Panel/Save" && step.mechanism === "cdp"))
assert.deepEqual(
  unchanged.steps.filter(({ op }) => op.startsWith("storage.expect")).map(({ changed }) => changed),
  [false, false],
)
console.log(
  `Chrome ${captured.browser?.version} verified command changes and screenshot comparisons`,
)
