import { expect, test } from "bun:test"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { releaseProject } from "../scripts/tegami.mts"

async function fixture(cwd: string, version: string, bump: "patch" | "minor" | "major") {
  await Bun.write(
    join(cwd, "package.json"),
    JSON.stringify({ name: "workspace", private: true, workspaces: ["packages/*"] }),
  )
  for (const name of ["core", "other"]) {
    await Bun.write(
      join(cwd, "packages", name, "package.json"),
      JSON.stringify({
        name: `@lapeljs/${name}`,
        version,
        dependencies: name === "other" ? { "@lapeljs/core": "workspace:*" } : undefined,
      }),
    )
  }
  await Bun.write(
    join(cwd, ".tegami/2026-12-27-abc123.md"),
    `---\npackages:\n  "npm:@lapeljs/core": ${bump}\n---\n\n### Test release\n`,
  )
  return releaseProject(cwd)
}

test("only core can enter the release lock, even with a second public workspace", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "lapel-release-"))
  const project = await fixture(dir.path, "0.0.0", "patch")
  const draft = await project.draft()
  expect([...draft.getPackageDrafts().keys()]).toEqual(["npm:@lapeljs/core"])
  await draft.apply()
  expect((await Bun.file(join(dir.path, "packages/core/package.json")).json()).version).toBe(
    "0.0.1",
  )
  const lock = await Bun.file(join(dir.path, ".tegami/publish-lock.yaml")).text()
  expect(lock).toContain("npm:@lapeljs/core")
  expect(lock).not.toContain("@lapeljs/other")
})

test("a minor release is allowed while a major changelog fails before versioning", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "lapel-release-"))
  const minor = await fixture(dir.path, "0.0.1", "minor")
  expect((await minor.draft()).hasPending()).toBe(true)
  const major = await fixture(dir.path, "0.1.0", "major")
  await expect(major.draft()).rejects.toThrow("Only @lapeljs/core 0.x.y")
})

test("publish planning rejects a manually bumped manifest before registry checks", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "lapel-release-"))
  const project = await fixture(dir.path, "1.0.0", "patch")
  await expect(project.getPublishStatus()).rejects.toThrow("Only @lapeljs/core 0.x.y")
})
