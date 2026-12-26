import { expect, test } from "bun:test"
import { cpSync, mkdtempDisposableSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
function run(cwd: string, status: number, ...args: string[]) {
  const child = Bun.spawnSync([process.execPath, cli, "verify", ...args, "--json"], { cwd })
  expect(child.exitCode, child.stdout.toString()).toBe(status)
  expect(child.stderr.toString()).toBe("")
  return JSON.parse(child.stdout.toString())
}

test("verification modes require an explicit, unambiguous scope", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "verify-options-"))
  for (const flags of [
    ["--changed"],
    ["--plan"],
    ["--clean", "--base", "HEAD"],
    ["--clean", "--changed", "--base", "HEAD"],
  ])
    expect(run(temp.path, 1, ...flags)).toMatchObject({
      command: "verify",
      ok: false,
      phase: "parse",
      code: "LAPEL_ARGUMENTS",
    })
  expect(readdirSync(temp.path)).toEqual([])
})

test("planning exposes missing native proof without building, running scenarios or seeding a cache", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "verify-plan-"))
  cpSync(join(import.meta.dir, "../../src/cli/starter"), temp.path, { recursive: true })
  writeFileSync(
    join(temp.path, "lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { story } from "lapel/testing"
    import { writeFileSync } from "node:fs"
    export default [story("mark-page", import.meta.url, Effect.sync(() => writeFileSync("ran","yes")))]
  `,
  )
  const before = readdirSync(temp.path)
  const clean = run(temp.path, 0, "--plan", "--clean")
  expect(clean).toMatchObject({
    status: "planned",
    ok: true,
    clean: true,
    planOnly: true,
    target: "chrome",
    artifact: null,
    browser: null,
    receipts: [],
    evidence: [],
    checks: { build: "not-run", chrome: "not-run", scenarios: "not-run" },
    required: [{ id: "mark-page", required: "keyboard.press" }],
    plan: { base: null, coverage: { unverifiedTriggers: ["mark-page"] } },
  })
  expect(clean.catalogSha256).toMatch(/^[a-f0-9]{64}$/)
  const unavailable = run(temp.path, 1, "--changed", "--base", "invalid..base", "--plan")
  expect(unavailable).toMatchObject({
    status: "blocked",
    ok: false,
    diagnostics: [{ code: "VerifyBase" }],
  })
  expect(readdirSync(temp.path)).toEqual(before)
})
