import assert from "node:assert/strict"
import { cpSync, mkdtempDisposableSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { requireOffline } from "../../../packages/lapel/src/cli/installed-scenario.ts"
import type { verify } from "../../../packages/lapel/src/cli/verify.ts"

requireOffline("chrome")
const root = resolve(import.meta.dir, "../../..")
const cli = join(root, "node_modules/.bin/lapel")
using scratch = mkdtempDisposableSync(join(root, ".lapel-recovery-"))

// Each suite gets its own project copy so independent runs can overlap.
async function run(
  name: string,
  args: string[],
  exit = 0,
  env: Record<string, string> = {},
): Promise<string> {
  const cwd = join(scratch.path, name)
  cpSync(join(import.meta.dir, "recovery"), cwd, { recursive: true })
  cpSync(join(import.meta.dir, "fixture/tsconfig.json"), join(cwd, "tsconfig.json"))
  const child = Bun.spawn([process.execPath, cli, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  })
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const log = output + errors
  if (args.includes("--json"))
    for (const value of ["PRIVATE_", "neverWritten"])
      assert(!log.includes(value), `The CLI disclosed ${value}`)
  assert.equal(code, exit, log)
  return output.trim()
}

type Report = Awaited<ReturnType<typeof verify>>
const [archive, proven, unproven] = await Promise.all([
  run("archive", ["zip", "extension.ts", "--outdir", join(scratch.path, "zip")]),
  run("proven", ["verify", "--clean", "--json"]).then((text): Report => JSON.parse(text)),
  run("unproven", ["verify", "--clean", "--json"], 1, { LAPEL_RECOVERY: "unproven" }).then(
    (text): Report => JSON.parse(text),
  ),
])

// Verification faulted the same bytes that the production ZIP command writes.
const zip = readFileSync(archive.slice("Packaged ".length))
const sha256 = new Bun.CryptoHasher("sha256").update(zip).digest("hex")
assert.equal(proven.status, "passed")
assert.equal(proven.artifact?.sha256, sha256)
const [receipt] = proven.receipts
assert.deepEqual(
  receipt?.scenarios?.map(({ name, status }) => [name, status]),
  ["Refused", "Partial", "Outage", "LostReply", "LateReply", "Corrupt", "Clock", "Reopened"].map(
    (name) => [name, "passed"],
  ),
)
const steps = receipt?.scenarios?.flatMap((scenario) => scenario.steps) ?? []
for (const { op, mode, mechanism } of steps) {
  if (op === "fault.expectInjected") assert.deepEqual([mode, mechanism], ["browser", "cdp"])
  else if (op.startsWith("fault.") || op.startsWith("clock.") || op === "storage.corrupt")
    assert.deepEqual([mode, mechanism], ["fixture", "fixture"])
}
// Leaving the outage's scope restored storage without an explicit call.
const outage = receipt?.scenarios?.find(({ name }) => name === "Outage")
assert.equal(outage?.steps.filter(({ op }) => op === "fault.recover").length, 1)
for (const id of ["Panel/Save", "Notes/Read"])
  assert(proven.evidence.some((entry) => entry.id === id && entry.status === "passed"))

// A fault that never fired cannot pass, and it leaves the next case untouched.
assert.equal(unproven.status, "failed")
assert.deepEqual(
  unproven.receipts[0]?.scenarios?.map(({ name, status, failedStep }) => [
    name,
    status,
    failedStep,
  ]),
  [
    ["Unused", "failed", "effect"],
    ["Missed", "failed", "fault.expectInjected"],
    ["Refused", "passed", undefined],
  ],
)
console.log(
  `Chrome ${proven.browser?.version} verified recovery from refused writes, an outage across restarts, lost and late replies, damaged storage, a controlled clock and reconnection on the production ZIP`,
)
