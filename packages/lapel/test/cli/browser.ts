import assert from "node:assert/strict"
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { launchBrowser } from "../../src/cli/dev/index.ts"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")
using temp = mkdtempDisposableSync(join(root, ".lapel-project-"))
const project = join(temp.path, "shortcut")
const run = (...args: string[]) => {
  const result = Bun.spawnSync([process.execPath, cli, ...args])
  assert.equal(result.exitCode, 0, result.stderr.toString())
  return result.stdout.toString().trim()
}
run("create", project)
const entry = join(project, "extension.ts")
const child = Bun.spawn([process.execPath, cli, "dev", entry, "--headless"], {
  stdout: "pipe",
  stderr: "inherit",
})
const timeout = setTimeout(() => child.kill("SIGTERM"), 15000)
try {
  let loaded = false
  let reloaded = false
  let output = ""
  for await (const chunk of child.stdout) {
    output += new TextDecoder().decode(chunk)
    if (!loaded && output.includes("Loaded extension")) {
      loaded = true
      writeFileSync(entry, readFileSync(entry, "utf8").replace("Page Outline", "New Outline"))
    }
    if (output.includes("Reloaded extension")) {
      reloaded = true
      break
    }
  }
  assert.ok(loaded && reloaded, "CLI did not load and reload the starter")
  assert.equal((await Bun.file(join(project, "dist/manifest.json")).json()).name, "New Outline")
} finally {
  clearTimeout(timeout)
  child.kill("SIGTERM")
  await child.exited
}
const archive = run("zip", entry).replace(/^Packaged /, "")
const unpacked = join(temp.path, "unpacked")
await new Bun.Archive(Bun.file(archive)).extract(unpacked)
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
