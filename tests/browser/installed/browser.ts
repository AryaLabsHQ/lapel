import assert from "node:assert/strict"
import { cpSync, existsSync, mkdtempDisposableSync, readFileSync } from "node:fs"
import { networkInterfaces } from "node:os"
import { join, resolve } from "node:path"

// Run in the disposable CLI image with --network none. Never install a test ZIP on the host.
assert.equal(process.platform, "linux")
assert.ok(existsSync("/.dockerenv"))
assert.deepEqual(Object.keys(networkInterfaces()), ["lo"])

// Keep the CLI's verification baseline private while resolving the same workspace packages.
const root = resolve(import.meta.dir, "../../..")
const cli = join(root, "node_modules/.bin/lapel")
using scratch = mkdtempDisposableSync(join(root, ".lapel-installed-"))
const cwd = join(scratch.path, "fixture")
cpSync(join(import.meta.dir, "fixture"), cwd, { recursive: true })

function run(args: string[], exit = 0, env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, cli, ...args], {
    cwd,
    env: { ...process.env, ...env },
    timeout: 60_000,
  })
  const output = result.stdout.toString().trim()
  if (args.includes("--json")) {
    const log = output + result.stderr
    for (const value of [
      "prior-item",
      "PRIVATE_NO_QUEUE",
      "PRIVATE_DUPLICATE",
      "clicked-item",
      "queueViewed",
      "#collect",
      "ignored-item",
      "new-item",
      "hiddenAccount",
      "account-id",
      "Private article",
      "Private shadow",
      "data-collector",
      "Pending items",
      "/read/article",
      scratch.path,
    ])
      assert.ok(!log.includes(value), "The CLI disclosed private fixture data")
  }
  assert.equal(result.exitCode, exit, `${args.join(" ")}\n${output}${result.stderr}`)
  return output
}

function zip(entry: string, name: string) {
  const output = run(["zip", entry, "--outdir", join(scratch.path, name)])
  assert.match(output, /^Packaged /)
  const path = output.slice("Packaged ".length)
  return { path, sha256: new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex") }
}

const previous = zip("previous.ts", "previous")
run(["build", "--outdir", join(scratch.path, "unpacked")])
const current = zip("extension.ts", "current")
assert.notEqual(current.sha256, previous.sha256)
const pin = { LAPEL_PREVIOUS_ZIP: previous.path, LAPEL_FIXTURE_SHA256: previous.sha256 }
const test = ["test", "--id", "Capture/Add", "--layer", "browser", "--json"]
const verify = ["verify", "--clean", "--json"]

const selected = JSON.parse(run(test, 0, pin))
assert.equal(selected.ok, true)
assert.equal(selected.id, "Capture/Add")
assert.equal(selected.passed, 1)
assert.equal(selected.scenarios[0].previousSha256, previous.sha256)
const byOp = (op: string) =>
  selected.scenarios[0].steps
    .filter((step: { op: string }) => step.op === op)
    .map((step: { changed?: boolean }) => step.changed)
// The shadow selectors and the three selectors for the static paragraph
// (including Playwright's :visible) cannot establish a DOM change.
assert.deepEqual(byOp("page.expectAttached"), [false, false, false, false, false, true])
assert.deepEqual(byOp("storage.expectRaw"), [true, false, true, true, true])
const steps = selected.scenarios[0].steps
assert.deepEqual(
  steps
    .filter(({ op }: { op: string }) => op === "page.expectAction")
    .map(({ reply }: { reply: string }) => reply),
  ["success", "success", "failure"],
)
for (const [op, mechanism] of [
  ["popup.click", "fixture"],
  ["page.click", "playwright"],
]) {
  const index = steps.findIndex((step: { op: string }) => step.op === op)
  assert.equal(steps[index]?.mechanism, mechanism)
  assert.equal(steps[index + 1].op, "storage.expectRaw")
  assert.equal(steps[index + 1].changed, true)
}
assert.deepEqual(
  selected.scenarios[0].steps.slice(0, 8).map(({ op }: { op: string }) => op),
  [
    "extension.installPrevious",
    "storage.seed",
    "storage.checkpoint",
    "extension.upgrade",
    "extension.expectSameId",
    "background.terminate",
    "page.open",
    "background.expectRunning",
  ],
)

const verified = JSON.parse(run(verify, 0, pin))
assert.equal(verified.status, "passed")
assert.equal(verified.checks.typecheck, "passed")
assert.equal(verified.artifact.sha256, current.sha256)
assert.equal(verified.receipts.length, 1)
const [receipt] = verified.receipts
assert.equal(receipt.id, "Capture")
assert.equal(receipt.proof.artifactSha256, current.sha256)
assert.deepEqual(receipt.scenarios, selected.scenarios)
assert.deepEqual(
  verified.evidence.map(
    ({ id, status, outcome }: { id: string; status: string; outcome: string }) => [
      id,
      status,
      outcome,
    ],
  ),
  [
    ["Capture", "passed", "background.expectRunning"],
    ["Capture/Add", "passed", "page.expectAction"],
    ["Capture/Resume", "passed", "popup.expectAction"],
    ["Panel", "passed", "popup.expectText"],
    ["Reader", "passed", "page.expectAttached"],
  ],
)
console.log(
  `Chrome ${verified.browser.version} passed installed upgrade, cold wake and typed actions`,
)

// Supply a different valid package so only the expected digest can rule it out.
const mismatch = JSON.parse(run(test, 1, { ...pin, LAPEL_PREVIOUS_ZIP: current.path }))
assert.equal(mismatch.ok, false)
assert.equal(mismatch.code, "LAPEL_PREVIOUS_ZIP")
assert.deepEqual(mismatch.scenarios, [
  {
    name: "Upgrade",
    status: "failed",
    failedStep: "session",
    code: "LAPEL_PREVIOUS_ZIP",
    steps: [],
  },
])

const skipped = JSON.parse(run(verify, 1, { ...pin, LAPEL_FIXTURE_SKIP_RESUME: "1" }))
assert.equal(skipped.ok, false)
const [unobserved] = skipped.receipts[0].scenarios
assert.equal(unobserved.steps.at(-1).op, "popup.close")
assert.equal(unobserved.status, "failed")
assert.equal(unobserved.failedStep, "assertion")
assert.ok(
  skipped.evidence.some(
    ({ id, status }: { id: string; status: string }) =>
      id === "Capture/Resume" && status !== "passed",
  ),
)
console.log("Chrome rejected the wrong previous ZIP and an unobserved action")

// A missing previous build must not drop results from another registration,
// including when selection by a covered ID returns two different owners.
const mixed = JSON.parse(
  run(["test", "--id", "Panel", "--layer", "browser", "--json"], 1, {
    ...pin,
    LAPEL_FIXTURE_MIXED: "1",
    LAPEL_PREVIOUS_ZIP: current.path,
  }),
)
assert.equal(mixed.code, "LAPEL_PREVIOUS_ZIP")
assert.equal(mixed.attempted, 2)
assert.equal(mixed.scenarios[0].status, "failed")
assert.equal(mixed.scenarios[1].status, "passed")
assert.equal(mixed.scenarios[1].name, "ReadPanel")
console.log("An unavailable previous build preserved the independent popup result")

const siblings = JSON.parse(
  run(verify, 1, {
    ...pin,
    LAPEL_FIXTURE_SIBLINGS: "1",
    LAPEL_FIXTURE_MIXED: "1",
    LAPEL_PREVIOUS_ZIP: current.path,
  }),
)
assert.equal(siblings.status, "failed")
const outcomes = siblings.receipts.flatMap(
  (group: { scenarios: { name: string; status: string; failedStep?: string }[] }) =>
    group.scenarios.map((test) => [test.name, test.status, test.failedStep]),
)
assert.deepEqual(outcomes, [
  ["Upgrade", "failed", "session"],
  ["Crashed", "failed", "effect"],
  ["Fresh", "passed", undefined],
  ["ReadPanel", "passed", undefined],
])
const codes = siblings.diagnostics.map(({ code }: { code: string }) => code)
assert.ok(codes.includes("LAPEL_PREVIOUS_ZIP"))
assert.ok(codes.includes("VerifyScenarioFailed"))
const resume = siblings.evidence.filter(({ id }: { id: string }) => id === "Capture/Resume")
assert.equal(resume.length, 2)
assert.equal(resume[0].status, "failed")
assert.equal(resume[1].scenario, "Fresh")
assert.equal(resume[1].status, "passed")
assert.equal(resume[1].reply, "failure")
console.log("A failed upgrade and a crashed case preserved an independent typed failure reply")
