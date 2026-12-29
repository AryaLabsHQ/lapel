import { expect, test } from "bun:test"
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { cleanPlan, loadInspection } from "../../src/cli/change-select.ts"
import { focusPlan, unchangedVisual } from "../../src/cli/focused.ts"
import { stageProject } from "../../src/cli/offline/inputs.ts"
import { sourceRevision } from "../../src/cli/revision.ts"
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
    planOnly: false,
    catalogSha256: null,
    required: [],
    checks: { archive: "not-run", catalog: "not-run", scenarios: "not-run", chrome: "not-run" },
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
})

test("changed automatic scripts can affect pages captured by another owner", async () => {
  using folder = mkdtempDisposableSync(join(import.meta.dir, "visual-overlap-"))
  cpSync(fixture, folder.path, { recursive: true })
  const entry = join(folder.path, "extension.ts")
  // One page can match several scripts, even with no import or covers edge
  // from the owner of its screenshot to this script's implementation.
  const implementation = "render-reader.ts"
  writeFileSync(join(folder.path, implementation), "export default 1")
  const catalog = await loadInspection(entry, "chrome")
  const nodes = catalog.nodes.map((node) =>
    node.id === "Reader" ? { ...node, implementation } : node,
  )
  const reader = nodes.find((node) => node.id === "Reader")
  expect(reader?.automatic).toBeDefined()
  const panel = catalog.tests.find((test) => test.id === "Panel")
  if (!panel) throw new Error("Missing popup fixture")
  const graph = { ...catalog, nodes, tests: [panel] }
  const plan = cleanPlan(entry, "chrome", graph)
  const select = async () => {
    const inputs = await runnerInputs(entry)
    return focusPlan(
      entry,
      inputs,
      { ...graph, revision: inputs.revision },
      plan,
      { kind: "visual", changed: true },
      {},
    )
  }
  const first = await select()
  first.accept()
  expect((await select()).plan.affected.tests).toEqual([])
  appendFileSync(join(folder.path, implementation), "\n// new page content")
  const selected = await select()
  expect(selected.plan.changed).toEqual([implementation])
  expect(selected.plan.affected.tests).toEqual([panel])
  selected.accept()
  const withoutReader = { ...graph, nodes: nodes.filter((node) => node.id !== "Reader") }
  const inputs = await runnerInputs(entry)
  const removal = focusPlan(
    entry,
    inputs,
    { ...withoutReader, revision: inputs.revision },
    plan,
    { kind: "visual", changed: true },
    {},
  )
  expect(removal.plan.affected.tests).toEqual([panel])
})

test("nested visual selection rechecks the staged workspace inputs before skipping and accepting", async () => {
  using folder = mkdtempDisposableSync(join(import.meta.dir, "visual-workspace-"))
  const app = join(folder.path, "apps/extension")
  const entry = join(app, "extension.ts")
  cpSync(fixture, app, { recursive: true })
  const sibling = join(folder.path, "packages/shared")
  mkdirSync(sibling, { recursive: true })
  const workspaces = {
    "": { name: "example" },
    "apps/extension": { name: "extension" },
    "packages/shared": { name: "shared" },
  }
  const patchedDependencies = { "dep@1.0.0": "dep.patch" }
  writeFileSync(
    join(folder.path, "bun.lock"),
    JSON.stringify({ workspaces, packages: {}, patchedDependencies }),
  )
  const rootManifest = join(folder.path, "package.json")
  const siblingManifest = join(sibling, "package.json")
  const config = join(folder.path, "tsconfig.base.json")
  const patch = join(folder.path, "dep.patch")
  writeFileSync(
    rootManifest,
    JSON.stringify({ workspaces: ["apps/*", "packages/*"], patchedDependencies }),
  )
  writeFileSync(join(app, "package.json"), JSON.stringify(workspaces["apps/extension"]))
  writeFileSync(siblingManifest, JSON.stringify(workspaces["packages/shared"]))
  writeFileSync(config, "{}")
  writeFileSync(patch, "patch")
  const catalog = await loadInspection(entry, "chrome")
  const plan = cleanPlan(entry, "chrome", catalog)
  const inputs = await runnerInputs(entry)
  const select = () =>
    focusPlan(entry, inputs, catalog, plan, { kind: "visual", changed: true }, {})
  const first = select()
  const all = first.plan.affected.tests
  expect(all.length).toBeGreaterThan(0)
  expect(first.dependencyDigest).toBeDefined()
  // Drift before the first acceptance must not publish even the old key.
  writeFileSync(config, '{"compilerOptions":{"strict":true}}')
  expect(first.stale()).toBeTrue()
  first.accept()
  expect(() => stageProject(entry, folder.path, first.dependencyDigest)).toThrow(
    "dependency inputs changed",
  )
  writeFileSync(config, "{}")
  expect(unchangedVisual(entry)).toBeUndefined()
  for (const path of [
    rootManifest,
    siblingManifest,
    config,
    patch,
    join(folder.path, "tsconfig.extra.json"),
  ]) {
    const previous = select()
    previous.accept()
    expect(unchangedVisual(entry)?.status).toBe("unaffected")
    expect(select().plan.affected.tests).toEqual([])
    appendFileSync(path, path.endsWith("extra.json") ? "{}" : "\n")
    // Neither the extension source revision nor the toolchain noticed this edit.
    expect(sourceRevision(entry)).toBe(inputs.revision)
    expect(previous.stale()).toBeTrue()
    expect(unchangedVisual(entry)).toBeUndefined()
    const current = select()
    expect(current.baseline).toBeNull()
    expect(current.plan.affected.tests).toEqual(all)
  }
  select().accept()
  writeFileSync(siblingManifest, "{")
  expect(unchangedVisual(entry)).toBeUndefined()
  const uncertain = select()
  expect(uncertain.dependencyDigest).toBeUndefined()
  expect(uncertain.plan.affected.tests).toEqual(all)
  uncertain.accept()
  expect(unchangedVisual(entry)).toBeUndefined()
})

test("offline checks reject ambiguous combinations before loading a project", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "args-"))
  for (const args of [
    ["verify", "--offline", "--runner", "/dev/null"],
    ["verify", "--local", "--offline"],
    ["verify", "--local", "--runner", "/dev/null"],
    ["verify", "--target", "firefox", "--offline", "--artifacts", "output"],
    ["test", "--id", "Panel", "--layer", "browser", "--target", "firefox", "--offline"],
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
})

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

test("a catalog sees --previous-zip where it registers an upgrade only with its ZIP", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "previous-"))
  cpSync(fixture, temp.path, { recursive: true })
  writeFileSync(join(temp.path, "old.zip"), "not the pinned ZIP")
  const tests = join(temp.path, "lapel.tests.ts")
  renameSync(tests, join(temp.path, "installed.ts"))
  writeFileSync(
    tests,
    `
import cases from "./installed.ts"
const [first] = cases
const previous = { sha256: "${"a".repeat(64)}" }
export default process.env.LAPEL_PREVIOUS_ZIP
  ? [...cases, { ...first, name: "Upgrade", uses: [...first.uses, "extension"], installation: { ...first.installation, previous } }]
  : cases
`,
  )
  // Only a registered upgrade makes the runner look at the ZIP, before it needs Docker.
  expect(invoke(temp.path, "verify", "--offline", "--previous-zip", "old.zip")).toMatchObject({
    ok: false,
    diagnostics: [{ code: "LAPEL_PREVIOUS_ZIP" }],
  })
})
