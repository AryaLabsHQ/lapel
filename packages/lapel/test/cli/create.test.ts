import { expect, test } from "bun:test"
import { existsSync, mkdtempDisposableSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import framework from "../../package.json" with { type: "json" }

const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
const create = join(import.meta.dir, "../../src/cli/create-lapel.ts")

function run(cwd: string, ...args: string[]) {
  const child = Bun.spawnSync([process.execPath, ...args], { cwd })
  expect(child.exitCode, child.stderr.toString() || child.stdout.toString()).toBe(0)
  return child.stdout.toString()
}

test("minimal is the default and invalid templates leave no project behind", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "create-"))
  const bad = Bun.spawnSync([process.execPath, create, "new", "--template", "unknown"], {
    cwd: temp.path,
  })
  expect(bad.exitCode).toBe(1)
  expect(bad.stderr.toString()).toContain("--template")
  expect(readdirSync(temp.path)).toEqual([])

  run(temp.path, create, "default")
  run(temp.path, cli, "create", "--template", "minimal", "explicit")
  const files = (project: string) =>
    readdirSync(join(temp.path, project)).map((file) => [
      file,
      readFileSync(join(temp.path, project, file), "utf8"),
    ])
  expect(files("default")).toEqual(files("explicit"))
  expect(existsSync(join(temp.path, "default/page.ts"))).toBe(true)
  expect(existsSync(join(temp.path, "default/popup.ts"))).toBe(false)
})

for (const template of ["popup", "complete"]) {
  test(`${template} builds only the declared hosts and registers their installed journeys`, () => {
    using temp = mkdtempDisposableSync(join(import.meta.dir, "create-"))
    const complete = template === "complete"
    run(temp.path, create, ".", "--template", template)
    const { dependencies } = JSON.parse(readFileSync(join(temp.path, "package.json"), "utf8"))
    for (const pkg of ["@ui-sdk/web", "@ui-sdk/core"] as const) {
      expect(dependencies[pkg]).toBe(framework.devDependencies[pkg])
    }
    expect(existsSync(join(temp.path, "overlay.ts"))).toBe(complete)
    expect(existsSync(join(temp.path, "fixture.ts"))).toBe(complete)
    const { manifest, nodes, tests } = JSON.parse(run(temp.path, cli, "inspect", "--json"))
    expect(manifest.action.default_popup).toBe("popup.html")
    expect(manifest.permissions).toEqual(["storage"])
    expect(manifest.host_permissions).toBeUndefined()
    expect(manifest.content_scripts).toEqual(
      complete
        ? [
            {
              matches: ["https://journal.example.test/essays/*"],
              js: ["content/Reader.js"],
              run_at: "document_idle",
            },
          ]
        : undefined,
    )
    expect(nodes).toContainEqual(
      expect.objectContaining({ id: "Preferences/Save", from: ["Panel"] }),
    )
    expect(nodes).toContainEqual(
      expect.objectContaining({
        id: "Preferences/Read",
        from: complete ? ["Panel", "Reader"] : ["Panel"],
      }),
    )
    expect(tests).toMatchObject([
      {
        name: "ChangePace",
        installation: { network: "offline" },
        covers: ["Panel/Load", "Panel/Save", "Preferences", "Preferences/Read", "Preferences/Save"],
      },
      ...(complete
        ? [
            {
              name: "ReadEssay",
              installation: { network: "offline" },
              covers: ["Preferences/Read", "Reader/Estimate"],
            },
          ]
        : []),
    ])

    run(temp.path, cli, "build")
    const dist = join(temp.path, "dist")
    expect(JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"))).toEqual(manifest)
    expect(existsSync(join(dist, "content/Reader.js"))).toBe(complete)
  })
}
