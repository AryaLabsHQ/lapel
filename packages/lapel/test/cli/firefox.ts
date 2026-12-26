import assert from "node:assert/strict"
import { existsSync, mkdtempDisposableSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeOutput } from "../../src/build/output.ts"
import { candidateFiles, Installation } from "../../src/cli/dev/install.ts"
import { openFirefox } from "../../src/cli/firefox/extension.ts"
import { firefoxTraces } from "../../src/cli/firefox/trace.ts"
import { digest } from "../../src/cli/revision.ts"
import { tracePrefix } from "../../src/cli/trace-protocol.ts"

const id = "lifecycle@lapel.example"
const nonce = crypto.randomUUID()
const traces = firefoxTraces(nonce)
using project = mkdtempDisposableSync(join(tmpdir(), "lapel-firefox-test-"))
const installation = new Installation()
const root = project.path
const extension = await openFirefox(id, true, false, traces.record)
const { firefox } = extension
async function update(name: string, version: string | null = "1", identity = id) {
  const manifest = {
    manifest_version: 3,
    name,
    version,
    browser_specific_settings: { gecko: { id: identity, strict_min_version: "153.0" } },
    permissions: ["storage"],
    background: { scripts: ["worker.js"] },
  }
  // Only report this revision once the *extension* observes the value saved
  // by the previous install, and has completed its own write.
  const worker = `
    (async()=>{
      const {previous}=await browser.storage.local.get("previous")
      await browser.storage.local.set({previous:browser.runtime.getManifest().name})
      if(previous!==${name === "First" ? "undefined" : JSON.stringify("First")})return
      console.debug(${JSON.stringify(tracePrefix + nonce)}+JSON.stringify({host:"worker",revision:${JSON.stringify(digest(name))}}))
    })()
  `
  writeOutput(
    root,
    new Map([
      ["manifest.json", JSON.stringify(manifest)],
      ["worker.js", worker],
    ]),
  )
  return installation.load(extension, root, candidateFiles(root))
}
async function observed(name: string) {
  const revision = digest(name)
  const until = Date.now() + 5000
  while (Date.now() < until) {
    if (traces.contexts().some((context) => context.revision === revision)) return
    await Bun.sleep(20)
  }
  throw new Error(`Firefox did not report ${name} after saving and reading local storage`)
}

try {
  assert.equal(firefox.display, undefined)
  await assert.rejects(firefox.send("browsingContext.getTree", { "moz:scope": "chrome" }))
  const first = await update("First")
  assert.equal(first.id, id)
  await observed("First")
  await assert.rejects(update("Rejected", null), /invalid web extension/i)
  assert.equal(JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")).name, "First")
  await assert.rejects(update("Replacement", "1", "other@lapel.example"), /ID changed/)
  const second = await update("Second")
  assert.equal(second.id, first.id)
  assert.notEqual(second.artifactSha256, first.artifactSha256)
  await observed("Second")
  traces.record(
    `console.debug: ${JSON.stringify(tracePrefix + JSON.stringify({ host: "worker", revision: digest("spoofed") }))}`,
  )
  assert.deepEqual(traces.contexts(), [{ host: "worker", revision: digest("Second") }])
} finally {
  try {
    await extension[Symbol.asyncDispose]()
  } finally {
    installation.close()
  }
}
assert.equal(existsSync(firefox.profile), false)
console.log(
  `Firefox ${firefox.version} retained storage after rejection and reload, uninstalled and removed its private profile`,
)
