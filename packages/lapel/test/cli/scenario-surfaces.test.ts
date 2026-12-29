import { expect, test } from "bun:test"
import { appendFileSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type Inspection, saveBaseline, selectChanges } from "../../src/cli/change-select.ts"
import { Diagnostic, type TestRef, validateResources } from "../../src/cli/protocol.ts"
import { snapshot } from "../../src/cli/revision.ts"

const nodes = [
  { id: "NewTab", type: "Chrome.NewTab" },
  { id: "NewTab/Load", type: "Chrome.NewTabCommand" },
  { id: "Probe", type: "Browser.ContentScript", automatic: { matches: [], world: "main" } },
]
const registration = {
  file: "lapel.tests.ts",
  layer: "browser",
  targets: ["chrome", "firefox"],
  name: "Surfaces",
} as const
const installation = { network: "offline", origins: ["https://site.test"] } as const

function refused(ref: TestRef, target: "chrome" | "firefox" = "chrome") {
  try {
    validateResources(nodes, [ref], target)
  } catch (error) {
    if (!(error instanceof Diagnostic)) throw error
    return error.fields
  }
  throw new Error("Accepted an unsupported registration")
}

test("new tab targets need the newTab service and Chrome", () => {
  const tab = { ...registration, id: "NewTab", uses: ["newTab"] }
  validateResources(nodes, [tab], "chrome")
  // An installed new tab scenario needs no fixture page.
  validateResources(nodes, [{ ...tab, targets: ["chrome"], installation }], "chrome")
  expect(refused(tab, "firefox")).toMatchObject({
    code: "LAPEL_TARGET_UNSUPPORTED",
    message: "New tab scenarios require Chrome. Firefox has no Chrome.NewTab support.",
  })
  expect(refused({ ...tab, uses: ["page"] })).toMatchObject({
    code: "LAPEL_TEST_TRIGGER",
    next: expect.stringContaining("new tab page with NewTab"),
  })
})

test("installed scenarios reject coverage they cannot observe", () => {
  const tab = {
    ...registration,
    id: "NewTab",
    uses: ["newTab", "page"],
    targets: ["chrome"] as const,
    installation,
  }
  expect(refused({ ...tab, covers: ["NewTab/Load"] }).message).toBe(
    "Installed scenarios cannot prove new tab commands. Only popup and overlay commands can be covered.",
  )
  expect(refused({ ...tab, covers: ["Probe"] }).message).toContain("Main-world")
})

test("new tab edits select the scenarios that drive a new tab", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "changed-"))
  const entry = join(temp.path, "extension.ts")
  for (const file of ["extension.ts", "new-tab.ts", "panel.ts", "cases.ts"])
    writeFileSync(join(temp.path, file), "")
  const base = { ...snapshot(entry), ref: "main", commit: "a".repeat(40) }
  const node = (id: string, type: string, definition: string) => ({
    id,
    type,
    definition,
    uses: [],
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
      node("NewTab", "Chrome.NewTab", "new-tab.ts"),
      node("Panel", "Browser.Popup", "panel.ts"),
    ],
    tests: [
      { id: "Panel", file: "cases.ts", layer: "browser", name: "Beside", uses: ["newTab"] },
      { id: "Panel", file: "cases.ts", layer: "browser", name: "Popup", uses: ["popup"] },
      { id: "NewTab", file: "cases.ts", layer: "browser", name: "Tab", uses: ["newTab"] },
    ],
  })
  saveBaseline(entry, "chrome", inspection())
  appendFileSync(join(temp.path, "new-tab.ts"), "// new behavior")
  const plan = selectChanges(entry, "chrome", inspection(), base)
  expect(plan.affected.ids).toEqual(["NewTab"])
  expect(plan.affected.tests.map((test) => test.name)).toEqual(["Beside", "Tab"])
})
