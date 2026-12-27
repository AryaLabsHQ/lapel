import { expect, test } from "bun:test"
import { appendFileSync, cpSync, mkdtempDisposableSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { cleanPlan, loadInspection } from "../../src/cli/change-select.ts"
import { focusPlan, unchangedVisual } from "../../src/cli/focused.ts"
import { runnerInputs } from "../../src/cli/verify-inputs.ts"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")
const fixture = join(root, "tests/browser/installed/experience")

function invoke(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, cli, ...args, "--json"], { cwd })
  expect(result.stderr.toString()).toBe("")
  const report = JSON.parse(result.stdout.toString())
  expect(result.exitCode).toBe(report.ok ? 0 : 1)
  return report
}

test("visual and focused checks select complete browser groups without advancing the check baseline", async () => {
  using folder = mkdtempDisposableSync(join(import.meta.dir, "visual-"))
  cpSync(fixture, folder.path, { recursive: true })
  const entry = join(folder.path, "extension.ts")
  const catalog = await loadInspection(entry, "chrome")
  const [first] = catalog.tests
  if (!first) throw new Error("Missing test fixture")
  const other = { ...first, name: "Other", covers: [] }
  const tests = [first, other]
  const graph = { ...catalog, tests }
  const plan = cleanPlan(entry, "chrome", graph)
  const inputs = await runnerInputs(entry)
  const visual = { kind: "visual", changed: true } as const
  const full = () => focusPlan(entry, inputs, graph, plan, visual, {})
  const byId = (id: string) => focusPlan(entry, inputs, graph, plan, { kind: "resource", id }, {})
  const command = byId("Panel/Save")
  expect(command.plan.affected.tests).toEqual(tests)
  expect(command.plan.affected.tests[0]).toBe(first)
  expect(() => byId("Other")).toThrow("match this selection")
  command.accept()
  expect(unchangedVisual(entry)).toBeUndefined()
  const selection = full()
  expect(selection.plan.affected.tests).toEqual(tests)
  expect(full().baseline).toBeNull()
  selection.accept()
  expect(full().baseline).toBe(inputs.revision)
  expect(full().plan.affected.tests).toEqual([])
  expect(
    focusPlan(entry, inputs, graph, plan, visual, { baselines: "reviewed" }).plan.affected.tests,
  ).toEqual(tests)
  expect(readdirSync(join(folder.path, ".lapel")).every((name) => name.startsWith("visual-"))).toBe(
    true,
  )
  expect(invoke(folder.path, "test", "--changed", "--visual")).toMatchObject({
    status: "unaffected",
    clean: false,
    ok: true,
    receipts: [],
    evidence: [],
    checks: { scenarios: "not-run", chrome: "not-run" },
    browser: null,
    artifact: null,
  })
  appendFileSync(join(folder.path, "popup.css"), "\nbutton{color:blue}\n")
  expect(unchangedVisual(entry)).toBeUndefined()
  expect(() => full()).toThrow("Sources changed")
  const next = await runnerInputs(entry)
  const selected = focusPlan(entry, next, { ...graph, revision: next.revision }, plan, visual, {})
  expect(selected.plan.changed).toEqual(["popup.css"])
  expect(selected.plan.affected.tests).toEqual(tests)
  selected.accept()
  expect(unchangedVisual(entry)?.revision).toBe(next.revision)
  writeFileSync(join(folder.path, "bun.lock"), "other dependency graph")
  expect(unchangedVisual(entry)).toBeUndefined()
}, 20_000)

test("offline checks reject ambiguous combinations before loading a project", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "args-"))
  for (const args of [
    ["verify", "--target", "firefox", "--offline"],
    ["verify", "--offline", "--runner", "/dev/null"],
    ["verify", "--all", "--offline"],
    ["verify", "--offline", "--capture-failures"],
    ["verify", "--offline", "--baselines", "approved"],
    ["verify", "--clean", "--artifacts", "output"],
    ["verify", "--offline", "--previous-zip", ""],
    ["test", "--id", "Panel", "--layer", "scene", "--offline"],
    ["test", "--visual", "--id", "Panel"],
    ["test", "--visual", "--target", "safari"],
    ["test", "--changed", "--id", "Panel", "--layer", "play"],
  ]) {
    expect(invoke(temp.path, ...args)).toMatchObject({ ok: false, code: "LAPEL_ARGUMENTS" })
  }
}, 20_000)

test("offline plans default to a full selection without running a container", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "plan-"))
  cpSync(fixture, temp.path, { recursive: true })
  const report = invoke(temp.path, "verify", "--offline", "--plan")
  expect(report).toMatchObject({
    ok: true,
    clean: true,
    status: "planned",
    browser: null,
    receipts: [],
  })
  expect(
    report.required.some((item: { required: string }) => item.required === "popup.command"),
  ).toBe(true)
})
