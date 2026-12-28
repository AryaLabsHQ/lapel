import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import manifest from "../packages/lapel/package.json" with { type: "json" }

test("the release archive includes the MIT license, public entry points and working starter inputs", async () => {
  using output = mkdtempDisposableSync(join(tmpdir(), "lapel-package-"))
  const root = resolve(import.meta.dir, "..")
  const path = join(output.path, "candidate.tgz")
  const packed = Bun.spawnSync([process.execPath, "pm", "pack", "--filename", path, "--quiet"], {
    cwd: join(root, "packages/lapel"),
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(packed.exitCode, packed.stderr.toString()).toBe(0)
  const files = await new Bun.Archive(Bun.file(path)).files()
  const content = async (name: string) => {
    const file = files.get(`package/${name}`)
    if (!file) throw new Error(`Missing ${name} in release archive`)
    return file.text()
  }
  expect(await content("LICENSE")).toBe(readFileSync(join(root, "LICENSE"), "utf8"))
  expect(JSON.parse(await content("package.json"))).toMatchObject({
    name: "@lapeljs/core",
    version: manifest.version,
    license: "MIT",
    publishConfig: { access: "public" },
  })
  for (const name of [...Object.values(manifest.exports), ...Object.values(manifest.bin)])
    expect(files.has(`package/${name.replace(/^\.\//, "")}`), name).toBe(true)
  for (const file of new Bun.Glob("**/*").scanSync({
    cwd: join(root, "packages/lapel/src/cli/starter"),
    onlyFiles: true,
  }))
    expect(files.has(`package/src/cli/starter/${file}`), file).toBe(true)
  for (const file of files.keys()) {
    expect(file).toMatch(/^package\/(?:src\/|(?:README\.md|LICENSE|package\.json)$)/)
    expect(file).not.toMatch(/\/(?:\.env|\.scratchpad|node_modules|\.git)(?:\.|\/|$)/)
  }
})
