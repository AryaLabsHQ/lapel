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
import { loadInspection, saveBaseline } from "../../src/cli/change-select.ts"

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
  expect(help).toMatch(/--smart .*affected tests/)
  expect(help).toMatch(/--clean .*all registered tests/)
  expect(help).toMatch(/--changed .*changes since --base/)
  expect(help).toMatch(/--base .*Git ref or commit/)
  expect(help).toMatch(/--plan .*without building or running tests/)
})

test("verification modes require an explicit, unambiguous scope", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "verify-options-"))
  for (const flags of [
    ["--changed"],
    ["--smart", "--clean"],
    ["--smart", "--changed", "--base", "HEAD"],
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
    selection: { mode: "clean", base: null, scope: "all" },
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
  expect(result.selection).toMatchObject({
    mode: "changed",
    base: "HEAD",
    commit: result.plan.base.commit,
  })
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
  expect(run(temp.path, 0, "--smart", "--plan")).toMatchObject({
    selection: { scope: "all", reason: "unsupported-path" },
    plan: { base: null },
    required: [{ id: "mark-page", required: "keyboard.press" }],
  })
})

test("smart plans use a pinned local graph and select changed groups offline without launching Docker", async () => {
  using project = agentProject()
  const entry = join(project.path, "extension.ts")
  const commit = commitFixture(project, ".", ":(exclude)node_modules")
  const catalog = await loadInspection(entry, "chrome")
  saveBaseline(entry, "chrome", catalog)
  appendFileSync(join(project.path, "test/Panel.cases.ts"), "\n// review popup behavior")
  const plan = run(project.path, 0, "--smart", "--offline", "--plan")
  expect(plan).toMatchObject({
    status: "planned",
    clean: false,
    selection: { mode: "smart", base: "HEAD", commit, scope: "affected", reason: "affected" },
    plan: { base: { graph: "known", commit }, changed: ["test/Panel.cases.ts"] },
    rerun: `bun lapel verify --target chrome --smart --base ${commit} --plan --offline --json`,
    evidenceSummary: { installed: false, artifactMatched: false, passed: 0, failed: 0, blocked: 0 },
    browser: null,
    receipts: [],
    evidence: [],
  })
  expect(plan.plan.affected.tests.length).toBeLessThan(catalog.tests.length)
  expect(plan.plan.affected.tests).toContainEqual(
    expect.objectContaining({ id: "Panel/CopyPage", layer: "play" }),
  )
  expect(plan.unverified).toContainEqual(
    expect.objectContaining({ id: "Panel", reason: "not-run" }),
  )
  const full = run(
    project.path,
    0,
    "--smart",
    "--base",
    commit,
    "--plan",
    "--offline",
    "--artifacts",
    "PRIVATE_OUTPUT",
    "--baselines",
    "PRIVATE_INPUT",
    "--capture-failures",
  )
  expect(full.selection).toMatchObject({
    mode: "smart",
    base: commit,
    scope: "all",
    reason: "external-inputs",
  })
  expect(full.plan.affected.tests).toEqual(catalog.tests)
  expect(full.rerun).toContain("--capture-failures")
  expect(full.rerun).toContain("LAPEL_ARTIFACTS")
  expect(JSON.stringify(full)).not.toContain("PRIVATE_")
  appendFileSync(join(project.path, "src/Panel.css"), "\n/* style */")
  const styles = run(project.path, 0, "--smart", "--plan")
  expect(styles.selection).toMatchObject({ scope: "all", reason: "styles" })
  expect(styles.plan.affected.tests).toEqual(catalog.tests)
}, 15000)

test("smart plans never turn an unchanged baseline, missing Git or an untracked addition into an empty pass", () => {
  using project = agentProject()
  const commit = commitFixture(project, ".", ":(exclude)node_modules")
  const all = run(project.path, 0, "--all", "--smart", "--plan")
  expect(all.selection).toEqual({ mode: "smart", base: "HEAD", commit })
  for (const result of all.results) {
    expect(result.selection).toMatchObject({
      mode: "smart",
      base: "HEAD",
      commit,
      scope: "all",
      reason: "unchanged",
    })
    expect(result.plan.changed).toEqual([])
    expect(result.plan.affected.tests.length).toBeGreaterThan(0)
    expect(result.receipts).toEqual([])
  }
  const absent = run(project.path, 0, "--smart", "--base", "missing-local-branch", "--plan")
  expect(absent.selection).toMatchObject({
    mode: "smart",
    base: "missing-local-branch",
    commit: null,
    scope: "all",
    reason: "unavailable-base",
  })
  expect(absent.plan.base).toBeNull()
  writeFileSync(join(project.path, "new-module.ts"), "export {}")
  const added = run(project.path, 0, "--smart", "--plan")
  expect(added.plan.changed).toEqual(["new-module.ts"])
  expect(added.selection).toMatchObject({ mode: "smart", scope: "all", reason: "unknown-graph" })
  expect(added.plan.affected.tests).toEqual(absent.plan.affected.tests)
}, 15000)
