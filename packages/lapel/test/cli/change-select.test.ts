import { expect, test } from "bun:test"
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { commitFixture } from "../../../../tests/agent-project.ts"
import { gitBaseline, resolveBase, validatePath } from "../../src/cli/baseline.ts"
import {
  changePlan,
  cleanPlan,
  type Inspection,
  loadInspection,
  saveBaseline,
  selectChanges,
} from "../../src/cli/change-select.ts"
import { check } from "../../src/cli/check.ts"
import { snapshot } from "../../src/cli/revision.ts"

const starter = join(import.meta.dir, "../../src/cli/starter")

function baseline(entry: string) {
  return { ...snapshot(entry), ref: "main", commit: "a".repeat(40) }
}

test("Git comparisons pin a commit and include untracked additions without updating the development cache", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "changed-"))
  const folder = join(temp.path, "examples/shortcut")
  cpSync(starter, folder, { recursive: true })
  commitFixture(temp, "examples/shortcut/extension.ts")
  const entry = join(folder, "extension.ts")
  const catalog = await loadInspection(entry, "chrome")
  const plan = changePlan(entry, "HEAD", "chrome", catalog)
  expect(plan.base?.commit).toMatch(/^[a-f0-9]{40,64}$/)
  expect(plan.changed).toContain("page.ts")
  expect(plan.coverage.unverifiedTriggers).toEqual(["mark-page"])
  expect(plan.affected.actions).toEqual(["Page/Mark"])
  expect(plan.affected.tests).toEqual([])
  expect(existsSync(join(folder, ".lapel"))).toBe(false)

  const git = gitBaseline(entry, "HEAD")
  expect(plan.base?.commit).toBe(git.commit)
  expect(Object.keys(git.files)).toEqual(["extension.ts"])
  expect(gitBaseline(entry, git.commit)).toEqual({ ...git, ref: git.commit })
  for (const ref of [
    "--help",
    "HEAD:path",
    "../HEAD",
    "HEAD..main",
    "HEAD\nmain",
    "no-such-ref-for-this-test",
  ])
    expect(() => resolveBase(entry, ref)).toThrow("Git baseline")
  for (const path of [
    "../private.ts",
    "/etc/service",
    "C:\\project",
    "src/../page.ts",
    "bad\nfile.ts",
  ])
    expect(() => validatePath(path)).toThrow("project-relative")
})

test("a Git inventory only accepts an immutable matching target graph, including removed files, permissions and tests", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "changed-"))
  const entry = join(temp.path, "extension.ts")
  const tests = join(temp.path, "lapel.tests.ts")
  cpSync(starter, temp.path, { recursive: true })
  writeFileSync(
    tests,
    `
    import { Effect } from "effect"
    import { play } from "@lapeljs/core/testing"
    export default [play("Page/Mark", import.meta.url, Effect.void)]
  `,
  )
  const base = baseline(entry)
  const original = await loadInspection(entry, "chrome")
  saveBaseline(entry, "chrome", original)
  const directory = join(temp.path, ".lapel")
  const file = join(directory, readdirSync(directory)[0] ?? "")
  const bytes = readFileSync(file)
  saveBaseline(entry, "chrome", { ...original, permissions: {} })
  expect(readFileSync(file)).toEqual(bytes)

  appendFileSync(join(temp.path, "page.ts"), "\n// change implementation\n")
  expect(() => selectChanges(entry, "chrome", original, base)).toThrow("Sources changed")
  const edited = await loadInspection(entry, "chrome")
  const changed = selectChanges(entry, "chrome", edited, base)
  expect(changed.changed).toEqual(["page.ts"])
  expect(changed.affected.tests).toMatchObject([{ id: "Page/Mark", layer: "play" }])
  expect(changed.coverage.unverifiedTriggers).toEqual(["mark-page"])

  writeFileSync(
    entry,
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    export default Extension.make("Empty", {name:"Empty",version:"1"}, Effect.void)
  `,
  )
  unlinkSync(tests)
  unlinkSync(join(temp.path, "page.ts"))
  const empty = await loadInspection(entry, "chrome")
  check({
    entry,
    incremental: true,
    source: snapshot(entry),
    inspection: empty,
    session: null,
    origin: "fresh",
  })
  const removed = selectChanges(entry, "chrome", empty, base)
  expect(removed.changed).toEqual(["extension.ts", "lapel.tests.ts", "page.ts"])
  expect(removed.base?.graph).toBe("known")
  expect(removed.resources?.removed).toContain("mark-page")
  expect(removed.affected.actions).toEqual(["Page/Mark"])
  expect(removed.affected.tests).toEqual([])
  expect(removed.permissions.removed).toEqual(["activeTab", "scripting"])
  expect(removed.permissions.reasons.before?.activeTab).toContain("mark-page → invoke → Page/Mark")
  expect(removed.permissions.reasons.after).toEqual({})
  expect(removed.coverage.unverifiedTriggers).toEqual([])
  expect(readFileSync(file)).toEqual(bytes)
  expect(selectChanges(entry, "firefox", { ...empty, target: "firefox" }, base).base?.graph).toBe(
    "unknown",
  )
  writeFileSync(file, "bad data")
  const unknown = selectChanges(entry, "chrome", empty, base)
  expect(unknown.base?.graph).toBe("unknown")
  expect(unknown.permissions.removed).toBeNull()
  expect(unknown.resources).toBeNull()
}, 15_000)

test("binding edits select callers and popup scenarios, command-specific edits expose missing proof", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "changed-"))
  const entry = join(temp.path, "extension.ts")
  for (const file of ["extension.ts", "binding.ts", "other.ts", "copy.ts", "cases.ts"])
    writeFileSync(join(temp.path, file), "")
  const base = baseline(entry)
  const node = (id: string, type: string, definition: string, uses: string[] = []) => ({
    id,
    type,
    definition,
    uses: uses.map((id) => ({ id })),
    permissions: [],
  })
  const inspection = (): Inspection => ({
    ok: true,
    target: "chrome",
    revision: snapshot(entry).revision,
    scripts: [],
    menus: [],
    manifest: {},
    permissions: {},
    nodes: [
      node("Binding/Save", "Binding", "binding.ts"),
      node("Panel/Copy", "Browser.PopupCommand", "copy.ts", ["Binding/Save"]),
      node("Panel/Other", "Browser.PopupCommand", "other.ts"),
      node("Panel", "Browser.Popup", "extension.ts", ["Panel/Copy", "Panel/Other"]),
    ],
    tests: [
      { id: "Panel/Copy", file: "cases.ts", layer: "play" },
      { id: "Panel/Other", file: "cases.ts", layer: "chrome" },
      { id: "Panel/Other", file: "cases.ts", layer: "play" },
    ],
  })
  const clean = cleanPlan(entry, "chrome", inspection())
  expect(clean.coverage.directPopupCommands).toEqual([])
  expect(clean.affected.tests).toHaveLength(3)
  saveBaseline(entry, "chrome", inspection())
  appendFileSync(join(temp.path, "binding.ts"), "// new value")
  const change = () => selectChanges(entry, "chrome", inspection(), base)
  expect(change().affected.ids).toEqual(["Binding/Save", "Panel", "Panel/Copy"])
  expect(change().affected.tests.map((test) => test.layer)).toEqual(["play", "chrome"])
  expect(change().coverage.missingBrowser).toEqual(["Panel/Copy"])
  expect(change().coverage.directPopupCommands).toEqual([])
  appendFileSync(join(temp.path, "copy.ts"), "// new behavior")
  expect(change().coverage.directPopupCommands).toEqual(["Panel/Copy"])
  appendFileSync(join(temp.path, "cases.ts"), "// test edit")
  expect(change().affected.tests).toHaveLength(3)
})
