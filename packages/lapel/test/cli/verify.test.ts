import { expect, test } from "bun:test"
import {
  appendFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { agentProject } from "../../../../tests/agent-project.ts"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

function failure(project: string, entry = "extension.ts") {
  const result = Bun.spawnSync([process.execPath, cli, "verify", entry, "--clean", "--json"], {
    cwd: project,
  })
  expect(result.exitCode).toBe(1)
  expect(result.stdout.toString() + result.stderr.toString()).not.toContain("CANARY")
  const report = JSON.parse(result.stdout.toString())
  expect(report).toMatchObject({ schemaVersion: 1, command: "verify", ok: false, clean: true })
  expect(report.diagnostics).toHaveLength(1)
  return report
}

test("clean verification overrides noCheck without emitting or updating the local cache", () => {
  using project = mkdtempDisposableSync(join(root, ".lapel-typecheck-"))
  writeFileSync(join(project.path, "extension.ts"), 'const value: number = "CANARY"')
  writeFileSync(
    join(project.path, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        noCheck: true,
        incremental: true,
        tsBuildInfoFile: "./cache",
        skipLibCheck: true,
      },
    }),
  )
  writeFileSync(join(project.path, "cache"), "untouched")
  const report = failure(project.path)
  expect(report.checks).toMatchObject({ typecheck: "failed", build: "not-run", chrome: "not-run" })
  expect(report.artifact).toBeNull()
  expect(readFileSync(join(project.path, "cache"), "utf8")).toBe("untouched")
  expect(readdirSync(project.path).sort()).toEqual(["cache", "extension.ts", "tsconfig.json"])
})

test("a rejected production build reports no archive, browser or scenario proof", () => {
  using project = mkdtempDisposableSync(join(root, ".lapel-build-"))
  writeFileSync(join(project.path, "extension.ts"), 'throw new Error("CANARY")')
  const report = failure(project.path)
  expect(report.checks).toMatchObject({
    typecheck: "skipped-no-config",
    build: "failed",
    archive: "not-run",
    chrome: "not-run",
    scenarios: "not-run",
  })
  expect(report.artifact).toBeNull()
  expect(report.receipts).toEqual([])
  expect(readdirSync(project.path)).toEqual(["extension.ts"])
})

test("an unreachable registration prevents browser or scenario credit", () => {
  using project = mkdtempDisposableSync(join(root, ".lapel-unreachable-"))
  writeFileSync(
    join(project.path, "extension.ts"),
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    export default Extension.make("Empty", { name: "Empty", version: "1.0" }, Effect.void)
  `,
  )
  writeFileSync(
    join(project.path, "lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { story } from "@lapeljs/core/testing"
    export default [story("Panel/Missing", import.meta.url, Effect.void)]
  `,
  )
  const report = failure(project.path)
  expect(report.checks).toMatchObject({
    typecheck: "skipped-no-config",
    archive: "passed",
    catalog: "failed",
    chrome: "not-run",
    scenarios: "not-run",
  })
  expect(report.diagnostics[0]).toMatchObject({
    code: "LAPEL_TEST_RESOURCE",
    resource: "Panel/Missing",
  })
})

for (const [name, config] of Object.entries({
  solution: { files: [], references: [{ path: "./lib" }] },
  excluded: { include: ["lib/*.ts"], compilerOptions: { skipLibCheck: true } },
})) {
  test(`clean verification rejects configs that omit the entry (${name})`, () => {
    using project = mkdtempDisposableSync(join(root, ".lapel-tsconfig-"))
    mkdirSync(join(project.path, "lib"))
    writeFileSync(join(project.path, "lib/tsconfig.json"), '{"compilerOptions":{"composite":true}}')
    writeFileSync(join(project.path, "lib/extension.ts"), "export {}")
    writeFileSync(join(project.path, "tsconfig.json"), JSON.stringify(config))
    writeFileSync(join(project.path, "extension.ts"), 'const x: number = "CANARY"')
    const report = failure(project.path)
    expect(report.checks).toMatchObject({ typecheck: "failed", build: "not-run" })
    expect(report.diagnostics[0]).toMatchObject({ code: "VerifyEntryExcluded", phase: "typecheck" })
  })
}

test("clean typecheck recognizes an entry reached through a project alias", () => {
  using project = mkdtempDisposableSync(join(root, ".lapel-alias-"))
  const real = join(project.path, "real project")
  mkdirSync(real)
  symlinkSync(real, join(project.path, "alias"))
  writeFileSync(
    join(real, "tsconfig.json"),
    JSON.stringify({
      files: ["../real project/custom.ts"],
      compilerOptions: { skipLibCheck: true },
    }),
  )
  writeFileSync(join(real, "custom.ts"), 'throw new Error("CANARY")')
  const report = failure(project.path, "alias/custom.ts")
  expect(report.checks).toMatchObject({ typecheck: "incomplete", build: "failed" })
})

test("clean verification checks TypeScript page and popup entries referenced by strings", () => {
  using project = agentProject()
  const config = join(project.path, "tsconfig.json")
  const { compilerOptions } = JSON.parse(readFileSync(config, "utf8"))
  writeFileSync(config, JSON.stringify({ compilerOptions, files: ["extension.ts"] }))
  for (const path of ["src/Page.ts", "src/Panel.ts"]) {
    appendFileSync(join(project.path, path), '\nconst hiddenError: number = "CANARY"\n')
  }
  const report = failure(project.path)
  expect(report.checks).toEqual({
    typecheck: "failed",
    build: "passed",
    archive: "passed",
    catalog: "passed",
    chrome: "not-run",
    scenarios: "not-run",
  })
  expect(report.receipts).toEqual([])
  expect(report.diagnostics[0]).toMatchObject({
    code: "VerifyEntryExcluded",
    phase: "typecheck",
    source: "src/Page.ts",
    related: ["src/Panel.ts"],
  })
})

test("a symlink to the content entry earns credit only for that file", () => {
  using project = agentProject()
  symlinkSync("Page.ts", join(project.path, "src/alias.ts"))
  const config = join(project.path, "tsconfig.json")
  const { compilerOptions } = JSON.parse(readFileSync(config, "utf8"))
  writeFileSync(
    config,
    JSON.stringify({ compilerOptions, files: ["extension.ts", "src/alias.ts"] }),
  )
  const report = failure(project.path)
  expect(report.diagnostics[0]).toMatchObject({
    code: "VerifyEntryExcluded",
    phase: "typecheck",
    source: "src/Panel.ts",
  })
  expect(report.diagnostics[0].related).toBeUndefined()
})
