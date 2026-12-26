import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"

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

test("the local binaries create a clean project and package the inspected plan", async () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-project-"))
  const project = join(temp.path, "My Extension")
  run(root, [join(root, "node_modules/.bin/create-lapel"), project])
  expect(run(root, [cli, "create", project], 1)).toContain("Refusing to replace")
  run(project, ["install", "--ignore-scripts"])
  run(project, ["run", "typecheck"])
  const local = "./node_modules/.bin/lapel"
  const inspect = run(project, [local, "inspect"])
  expect(inspect).toContain("activeTab  mark-page → invoke → Page/Mark")
  const graph = JSON.parse(run(project, [local, "inspect", "--json"]))
  const outdir = join(project, "dist")
  expect(existsSync(outdir)).toBe(false)
  const assets = join(project, "public")
  mkdirSync(assets)
  const icon = Buffer.from([0, 255, 1, 2])
  writeFileSync(join(assets, "icon.png"), icon)
  writeFileSync(join(assets, ".env"), "hidden")
  run(project, [local, "build"])
  expect(JSON.parse(readFileSync(join(outdir, "manifest.json"), "utf8"))).toEqual(graph.manifest)
  const zip = run(project, [local, "zip"])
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
  expect(run(project, [local, "zip"]).trim()).toBe(`Packaged ${zip}`)
  expect(readFileSync(zip)).toEqual(bytes)
  writeFileSync(zip, "edited")
  expect(run(project, [local, "zip"], 1)).toContain("Refusing to overwrite")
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
  expect(readdirSync(temp.path)).toEqual(["extension.ts"])
})
