import { expect, test } from "bun:test"
import {
  appendFileSync,
  cpSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { agentProject, commitFixture } from "../../../../tests/agent-project.ts"

const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
function run(cwd: string, status: number, ...args: string[]) {
  const child = Bun.spawnSync([process.execPath, cli, "verify", ...args, "--json"], { cwd })
  expect(child.exitCode, child.stdout.toString()).toBe(status)
  expect(child.stderr.toString()).toBe("")
  return JSON.parse(child.stdout.toString())
}

test("verify help explains browser defaults, selection and planning", () => {
  const result = Bun.spawnSync([process.execPath, cli, "verify", "--help"])
  expect(result.exitCode).toBe(0)
  const help = Bun.stripANSI(result.stdout.toString())
  expect(help).toMatch(/--target .*defaults to Chrome/)
  expect(help).toMatch(/--clean .*all registered tests/)
  expect(help).toMatch(/--changed .*changes since --base/)
  expect(help).toMatch(/--base .*Git ref or commit/)
  expect(help).toMatch(/--plan .*without building or running tests/)
})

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
    import { story } from "@lapeljs/core/testing"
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

function changed(cwd: string, status = 0) {
  return run(cwd, status, "--changed", "--base", "HEAD", "--plan")
}

test("removing one scenario on an unseen base retains the menu obligation", () => {
  using temp = agentProject()
  commitFixture(temp, ".", ":(exclude)node_modules")
  appendFileSync(
    join(temp.path, "test/Browser.cases.ts"),
    '.filter(item => item.name !== "CopySelection")',
  )
  const result = changed(temp.path)
  expect(result.plan.base.graph).toBe("unknown")
  expect(result.plan.changed).toEqual(["test/Browser.cases.ts"])
  const id = "copy-selection-as-markdown"
  expect(result.required).toContainEqual({ id, required: "menu.choose", registrations: [id] })
  expect(result.plan.coverage.unverifiedTriggers).toEqual([id])
  expect(result.plan.permissions.added).toBeNull()
  expect(result.plan.resources).toBeNull()
})

test("wiring a shortcut from a separate module on an unseen base requires its keyboard event", () => {
  using temp = agentProject()
  const entry = join(temp.path, "extension.ts")
  const wired = readFileSync(entry, "utf8")
  writeFileSync(entry, wired.replace("yield* Shortcut", ""))
  appendFileSync(
    join(temp.path, "test/Browser.cases.ts"),
    '.filter(item => item.name !== "CopyShortcut")',
  )
  commitFixture(temp, ".", ":(exclude)node_modules")
  writeFileSync(entry, wired)
  const result = changed(temp.path)
  expect(result.plan.base.graph).toBe("unknown")
  expect(result.plan.changed).toEqual(["extension.ts"])
  const id = "copy-as-markdown"
  expect(result.required).toContainEqual({ id, required: "keyboard.press", registrations: [id] })
  expect(result.plan.coverage.unverifiedTriggers).toEqual([id])
})

test("planning flags activeTab subframe menus only for affected Safari resources", () => {
  using temp = agentProject()
  const plan = run(temp.path, 0, "--all", "--plan")
  expect(plan.results.map((item: { diagnostics: unknown }) => item.diagnostics)).toMatchObject([
    [],
    [],
    [
      {
        code: "VerifySafariFrameMenu",
        phase: "plan",
        target: "safari",
        field: "activeTab",
        related: ["copy-page-as-markdown", "copy-selection-as-markdown"],
        message: expect.stringContaining("srcdoc"),
      },
    ],
  ])
})

test("an identical base selects no tests even without a stored graph", () => {
  using temp = agentProject()
  commitFixture(temp, ".", ":(exclude)node_modules")
  const result = changed(temp.path)
  expect(result.plan.changed).toEqual([])
  expect(result.plan.affected.tests).toEqual([])
  expect(result.required).toEqual([])
  expect(
    run(temp.path, 0, "--target", "safari", "--changed", "--base", "HEAD", "--plan").diagnostics,
  ).toEqual([])
})

test("an unsupported Git link reports its path and an actionable alternative", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "verify-link-"))
  cpSync(join(import.meta.dir, "../../src/cli/starter"), temp.path, { recursive: true })
  symlinkSync("resources.ts", join(temp.path, "alias.ts"))
  commitFixture(temp, ".")
  expect(changed(temp.path, 1)).toMatchObject({
    status: "blocked",
    diagnostics: [
      { code: "VerifyBasePath", source: "alias.ts", next: expect.stringContaining("--clean") },
    ],
  })
})
