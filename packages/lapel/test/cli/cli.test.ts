import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

function run(cwd: string, args: string[], status = 0) {
  const result = Bun.spawnSync([process.execPath, ...args], { cwd })
  expect(result.exitCode, result.stderr.toString()).toBe(status)
  return (status ? result.stderr : result.stdout).toString()
}

test("create in an empty working directory preserves the directory itself", () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-project-"))
  const inode = statSync(temp.path).ino
  run(temp.path, [cli, "create", "."])
  expect(statSync(temp.path).ino).toBe(inode)
  expect(existsSync(join(temp.path, "extension.ts"))).toBe(true)
})

test("create resolves the private dependency from the physical directory of an external project", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-starter-"))
  const parent = join(temp.path, "nested", "physical", "parent")
  mkdirSync(parent, { recursive: true })
  const alias = join(temp.path, "short")
  symlinkSync(parent, alias)
  run(root, [cli, "create", join(alias, "project")])
  const project = join(parent, "project")
  const { compilerOptions } = JSON.parse(readFileSync(join(project, "tsconfig.json"), "utf8"))
  expect(compilerOptions).toMatchObject({ strict: true, exactOptionalPropertyTypes: true })
  const { dependencies } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"))
  const dependency = resolve(realpathSync(project), dependencies.lapel.replace(/^file:/, ""))
  expect(dependency).toBe(realpathSync(join(root, "packages/lapel")))
})

test("the local binaries create a project and package the inspected plan", async () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-project-"))
  const project = join(temp.path, "My Extension")
  run(root, [join(root, "node_modules/.bin/create-lapel"), project])
  expect(run(root, [cli, "create", project], 1)).toContain("Refusing to replace")
  const inspect = run(project, [cli, "inspect"])
  expect(inspect).toContain("activeTab  mark-page → invoke → Page/Mark")
  // A relative content entry follows the extension, even when the caller is elsewhere.
  const entry = join(project, "extension.ts")
  const graph = JSON.parse(run(root, [cli, "inspect", entry, "--json"]))
  expect(graph.manifest.permissions).toEqual(["activeTab", "scripting"])
  expect(graph.scripts[0].entry).toBe(pathToFileURL(join(project, "page.ts")).href)
  const outdir = join(project, "dist")
  expect(existsSync(outdir)).toBe(false)
  const assets = join(project, "public")
  mkdirSync(assets)
  const icon = Buffer.from([0, 255, 1, 2])
  writeFileSync(join(assets, "icon.png"), icon)
  writeFileSync(join(assets, ".env"), "hidden")
  run(root, [cli, "build", entry])
  expect(JSON.parse(readFileSync(join(outdir, "manifest.json"), "utf8"))).toEqual(graph.manifest)
  const zip = run(project, [cli, "zip"])
    .trim()
    .replace(/^Packaged /, "")
  const bytes = readFileSync(zip)
  const files = await new Bun.Archive(bytes).files()
  expect([...files.keys()].sort()).toEqual([
    "content/Page.js",
    "icon.png",
    "manifest.json",
    "worker.js",
  ])
  const image = files.get("icon.png")
  if (!image) throw new Error("Missing icon.png")
  expect(Buffer.from(await image.arrayBuffer())).toEqual(icon)
  expect(await files.get("manifest.json")?.text()).toBe(
    readFileSync(join(outdir, "manifest.json"), "utf8"),
  )
  expect(run(project, [cli, "zip"]).trim()).toBe(`Packaged ${zip}`)
  expect(readFileSync(zip)).toEqual(bytes)
  writeFileSync(zip, "edited")
  expect(run(project, [cli, "zip"], 1)).toContain("Refusing to overwrite")
  expect(readFileSync(zip, "utf8")).toBe("edited")
}, 20000)

test("diagnoses missing definitions and invalid plans without emitting output", () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-project-"))
  expect(run(temp.path, [cli, "inspect"], 1)).toContain("Cannot load extension.ts")
  const path = join(temp.path, "extension.ts")
  writeFileSync(path, "export default {}")
  expect(run(temp.path, [cli, "build"], 1)).toContain("Extension.make")
  writeFileSync(
    path,
    `
    import { Extension } from "lapel"
    import { Effect } from "effect"
    export default Extension.make("Invalid", { name: "Bad", version: "0" }, Effect.void)
  `,
  )
  expect(run(temp.path, [cli, "zip"], 1)).toContain("Invalid Chrome version")
  writeFileSync(
    path,
    `
    import { Extension } from "lapel"
    import { Effect } from "effect"
    export default Extension.at(Extension.make("Invalid", { name: "Bad", version: "1" }, Effect.void), 42)
  `,
  )
  expect(run(temp.path, [cli, "inspect"], 1)).toContain("Extension.make")
  expect(readdirSync(temp.path)).toEqual(["extension.ts"])
})
