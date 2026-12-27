import assert from "node:assert/strict"
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { launchBrowser } from "../../src/cli/dev/index.ts"

const root = resolve(import.meta.dir, "../../../..")
using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-external-"))
const parent = join(temp.path, "nested", "projects")
mkdirSync(parent, { recursive: true })
const alias = join(temp.path, "alias")
symlinkSync(parent, alias)
const run = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync([process.execPath, ...args], { cwd })
  assert.equal(result.exitCode, 0, `${result.stdout}${result.stderr}`)
  return result.stdout.toString().trim()
}
run(root, "create-lapel", join(alias, "shortcut"))
const project = realpathSync(join(alias, "shortcut"))
run(
  project,
  "install",
  "--ignore-scripts",
  ...(process.env.LAPEL_TEST_OFFLINE === "1" ? ["--offline"] : []),
)
// Typecheck a real popup stylesheet in the standalone project, outside the repo's declarations.
writeFileSync(join(project, "style.css"), ".popup-only { color: navy }")
writeFileSync(join(project, "popup.ts"), 'import "./style.css"\n')
run(project, "run", "typecheck")
const cli = join(project, "node_modules/.bin/lapel")
const entry = join(project, "extension.ts")
const inspect = () => JSON.parse(run(project, cli, "inspect", "--json"))
const initial = inspect()
function changed() {
  const report = JSON.parse(run(project, cli, "check", "--changed", "--json"))
  assert.equal(report.planOrigin, "dev")
  assert.equal(report.revision, report.session.loaded)
  assert.equal(report.stale, false)
  return report
}
const child = Bun.spawn([process.execPath, cli, "dev", "--headless"], {
  cwd: project,
  stdout: "pipe",
  stderr: "pipe",
})
const timeout = setTimeout(() => child.kill("SIGTERM"), 15000)
try {
  let loaded = false
  let reloaded = false
  let recovered = false
  let output = ""
  for await (const chunk of child.stdout) {
    output += new TextDecoder().decode(chunk)
    if (!loaded && output.includes("Loaded extension")) {
      loaded = true
      assert.deepEqual(inspect(), initial)
      const first = changed()
      assert.equal(first.revision, initial.revision)
      assert.equal(first.baseline, null)
      assert.deepEqual(changed().changed, [])
      writeFileSync(entry, readFileSync(entry, "utf8").replace("Page Outline", "New Outline"))
    }
    if (!reloaded && output.includes("Reloaded extension")) {
      reloaded = true
      const update = changed()
      assert.deepEqual(update.changed, ["extension.ts"])
      assert.equal(update.baseline, initial.revision)
      assert.notEqual(update.revision, initial.revision)
      assert.equal(inspect().manifest.name, "New Outline")
      assert.deepEqual(changed().affected, { ids: [], actions: [], permissions: [], tests: [] })
      const fresh = JSON.parse(run(project, cli, "check", "--json"))
      assert.equal(fresh.planOrigin, "fresh")
      assert.equal(fresh.revision, update.revision)
      output = ""
      writeFileSync(join(project, "lapel.tests.ts"), 'throw new Error("PRIVATE_CATALOG")')
      for await (const chunk of child.stderr) {
        output += new TextDecoder().decode(chunk)
        if (output.includes("Cannot refresh the test catalog")) break
      }
      assert.match(output, /Cannot refresh the test catalog/)
      const invalid = Bun.spawnSync([process.execPath, cli, "check", "--changed", "--json"], {
        cwd: project,
      })
      assert.equal(invalid.exitCode, 1)
      assert.equal(JSON.parse(invalid.stdout.toString()).code, "InvalidTestCatalog")
      assert.ok(!invalid.stdout.toString().includes("PRIVATE_CATALOG"))
      recovered = true
      break
    }
  }
  assert.ok(loaded && reloaded && recovered, "CLI did not report the starter and catalog edits")
  assert.equal((await Bun.file(join(project, "dist/manifest.json")).json()).name, "New Outline")
} finally {
  clearTimeout(timeout)
  child.kill("SIGTERM")
  await child.exited
}
const archive = run(project, cli, "zip").replace(/^Packaged /, "")
const unpacked = join(temp.path, "unpacked")
await new Bun.Archive(Bun.file(archive)).extract(unpacked)
// Re-exporting the nested definition must preserve its explicit base for both commands.
const source = join(project, "src")
mkdirSync(source)
for (const file of ["resources.ts", "page.ts"]) renameSync(join(project, file), join(source, file))
renameSync(entry, join(source, "starter.ts"))
writeFileSync(
  join(source, "extension.ts"),
  `import { Extension } from "@lapeljs/core"
import starter from "./starter.ts"
export default Extension.at(starter, import.meta.url)
`,
)
writeFileSync(entry, 'export { default } from "./src/extension.ts"\n')
assert.match(run(project, cli, "inspect"), /Page\/Mark/)
run(project, cli, "build")
assert.equal((await Bun.file(join(project, "dist/manifest.json")).json()).name, "New Outline")
console.log("Inspect and build honored the re-exported definition's source")

// Check the actual guide in the installed project, without workspace-only dependencies or types.
const guide = readFileSync(join(root, "docs/runtime.md"), "utf8")
const modules = [...guide.matchAll(/^`{3}ts (\w+\.ts)\n([\s\S]+?)^`{3}/gm)]
assert.deepEqual(modules.map(([, file]) => file).sort(), [
  "extension.ts",
  "page.ts",
  "popup.ts",
  "resources.ts",
])
for (const [, file, source] of modules) {
  assert.ok(file && source)
  writeFileSync(join(project, file), source)
}
run(project, "run", "typecheck")
run(project, cli, "build")
const manifest = await Bun.file(join(project, "dist/manifest.json")).json()
assert.deepEqual(manifest.permissions, ["activeTab", "clipboardWrite", "contextMenus", "scripting"])
assert.equal(manifest.action.default_popup, "popup.html")
console.log("Standalone project typechecked and built the runtime guide")

await using context = await launchBrowser(true)
const browser = context.browser()
assert.ok(browser)
const session = await browser.newBrowserCDPSession()
const { id } = await session.send("Extensions.loadUnpacked", { path: unpacked })
const { extensions } = await session.send("Extensions.getExtensions")
const installed = extensions.find((ext) => ext.id === id)
assert.ok(installed?.enabled)
assert.equal(installed.name, "New Outline")
console.log("CLI reloaded new source and Chrome accepted the extracted ZIP")
