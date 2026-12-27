import assert from "node:assert/strict"
import { cpSync, mkdtempDisposableSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { requireOffline } from "../../../packages/lapel/src/cli/installed-scenario.ts"
import type { verify } from "../../../packages/lapel/src/cli/verify.ts"
import { collectVisuals } from "../../../packages/lapel/src/cli/visual.ts"
import { decodeScreenshot } from "../../../packages/lapel/src/cli/visual-png.ts"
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

function run(suite: "reference" | "compare" | "duplicates"): Awaited<ReturnType<typeof verify>> {
  const result = Bun.spawnSync([process.execPath, cli, "verify", "--clean", "--json"], {
    cwd,
    env: {
      ...process.env,
      LAPEL_EXPERIENCE: suite,
      LAPEL_ARTIFACTS: { reference, compare: current, duplicates: undefined }[suite],
      LAPEL_BASELINES: suite === "compare" ? reference : undefined,
      LAPEL_CAPTURE_FAILURES: suite === "compare" ? "1" : undefined,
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
  assert.equal(result.exitCode, suite === "reference" ? 0 : 1, log)
  return JSON.parse(output)
}

function digest(directory: string, id: string) {
  const png = readFileSync(join(directory, `${id}.png`))
  assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a")
  return new Bun.CryptoHasher("sha256").update(png).digest("hex")
}

const captured = run("reference")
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
  // Sample the top-left background pixel after the row's filter byte. The
  // transition must have reached its final color without a sleep in the test.
  const { buffer } = decodeScreenshot(readFileSync(join(reference, `${id}.png`)))
  assert.equal(buffer.toString("hex", 1, 4), id === "draft" ? "ff0000" : "0000ff")
}

// Reopen the same extension in fresh profiles. A failed comparison must preserve
// the actual PNG and the successful sibling's independently graded command.
const checked = run("compare")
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
assert.deepEqual(
  receipt.failures
    ?.filter((failure) => failure.category === "assertion")
    .map((failure) => failure.missingOutcome),
  ["Panel/Save", "Panel/Save", "Panel/Save"],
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

// Even when no PNGs are written, names are shared by all cases in a run.
// The second use fails at the capture step, preserving earlier and later proof.
const duplicates = run("duplicates")
assert.equal(duplicates.status, "failed")
assert.deepEqual(
  duplicates.receipts.map(({ id, failedCases }) => [id, failedCases]),
  [
    ["Panel", [2]],
    ["Reader", [1]],
  ],
)
for (const group of duplicates.receipts) {
  const [failure] = group.failures ?? []
  assert(failure)
  const scenario = group.scenarios?.[failure.case - 1]
  assert(scenario)
  assert.equal(failure.category, "duplicate-screenshot")
  assert.equal(failure.control, "screenshot")
  assert.equal(failure.step, group.id === "Panel" ? "popup.control" : "page.control")
  assert.equal(failure.stepIndex, scenario.steps.length + 1)
}
assert.deepEqual(
  collectVisuals(duplicates.receipts).map(({ id, persisted }) => [id, persisted]),
  [
    ["draft", false],
    ["saved", false],
    ["items", false],
  ],
)
assert.deepEqual(
  duplicates.evidence.filter(({ status }) => status === "passed").map(({ id }) => id),
  ["Panel", "Panel/Save", "Reader"],
)
console.log(
  `Chrome ${captured.browser?.version} verified command changes, screenshot comparisons and duplicate names`,
)
