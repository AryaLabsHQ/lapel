import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

function failure(project: string) {
  const result = Bun.spawnSync([process.execPath, cli, "verify", "--clean", "--json"], {
    cwd: project,
  })
  expect(result.exitCode).toBe(1)
  expect(result.stdout.toString() + result.stderr.toString()).not.toContain("CANARY")
  const report = JSON.parse(result.stdout.toString())
  expect(report).toMatchObject({ schemaVersion: 1, command: "verify", ok: false, clean: true })
  expect(report.diagnostics).toHaveLength(1)
  return report
}

test("clean verification typechecks without emitting or updating a local incremental cache", () => {
  using project = mkdtempDisposableSync(join(root, ".lapel-typecheck-"))
  writeFileSync(join(project.path, "extension.ts"), 'const value: number = "CANARY"')
  writeFileSync(
    join(project.path, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { incremental: true, tsBuildInfoFile: "./cache", skipLibCheck: true },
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
    import { Extension } from "lapel"
    export default Extension.make("Empty", { name: "Empty", version: "1.0" }, Effect.void)
  `,
  )
  writeFileSync(
    join(project.path, "lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { story } from "lapel/testing"
    export default [story("Panel/Missing", import.meta.url, Effect.void)]
  `,
  )
  const report = failure(project.path)
  expect(report.checks).toMatchObject({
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
