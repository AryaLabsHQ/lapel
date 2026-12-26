import assert from "node:assert/strict"
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { agentProject } from "../../../../tests/agent-project.ts"
import { build } from "../../src/build/index.ts"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { load } from "../../src/cli/load.ts"
import { sourceRevision } from "../../src/cli/revision.ts"
import { runChrome } from "../../src/cli/tests.ts"
import { collectTraces } from "../../src/cli/trace.ts"

using project = agentProject()
const root = project.path
const entry = join(root, "extension.ts")
const outdir = join(root, "dist")
// Reject the actual popup's storage write in a disposable copy of the example.
// The registered Chrome fixture forwards no clipboard data outside the fixture.
appendFileSync(
  join(root, "src", "Panel.ts"),
  `
if(typeof chrome !== "undefined" && chrome.storage?.local){
  chrome.storage.local.set=async()=>{throw new Error("trace-private-cause")}
}
`,
)
const extension = await Effect.runPromise(load(entry))
const revision = sourceRevision(entry, outdir)
await Effect.runPromise(
  build(extension, { outdir, publicDir: join(root, "public"), devRevision: revision }),
)

await using context = await launchBrowser(true)
const browser = context.browser()
assert.ok(browser)
const traces = await collectTraces(context)
const cdp = await browser.newBrowserCDPSession()
const { id: extensionId } = await cdp.send("Extensions.loadUnpacked", { path: outdir })
traces.loaded(extensionId)
const id = "Panel/CopyPage"
const receipt = await runChrome({
  layer: "toolbar",
  entry,
  revision,
  id,
  context,
  extensionId,
  dev: true,
})
assert.equal(receipt.passed, 1, JSON.stringify(receipt))
assert.equal(receipt.clipboardAttempts, 1)
const report = traces.last()
assert.ok(report)
assert.equal(report.revision, revision)
assert.equal(report.truncated, false)
assert.ok(
  report.events.every((event) => event.trace === report.trace && event.revision === revision),
)
const observed = report.events.map((e) => [e.host, e.kind, e.event, e.id, e.reason ?? e.saved])
const expect = (event: string, id: string) => {
  const matching = report.events.filter((item) => item.event === event && item.id === id)
  assert.equal(matching.length, 1, JSON.stringify(observed))
  return matching[0]
}
expect("input", "ClickedCopy")
assert.equal(expect("started", id)?.root, true)
const action = report.events.filter((e) => e.event === "ok" && e.id === "Page/ReadPage")
assert.deepEqual(
  action.map((e) => [e.host, e.kind]),
  [
    ["content", "action"],
    ["popup", "rpc"],
    ["popup", "binding"],
  ],
)
expect("started", "Binding/CopyAndSave")
assert.equal(expect("failed", "Binding/CopyAndSave")?.reason, "WriteFailed")
assert.equal(expect("attempt", "Clipboard/write")?.host, "popup")
expect("ok", "Clipboard/write")
assert.equal(expect("failed", "Storage/lastClip/write")?.reason, "WriteFailed")
assert.equal(expect("message", "Copied")?.saved, false)
expect("settled", id)
assert.doesNotMatch(
  JSON.stringify(report),
  /trace-private-cause|Field notes|Morning|Bring water|fixture\.test|https?:/,
)
console.log(
  "Chrome correlated Panel/CopyPage, document RPC, one clipboard attempt and a failed save",
)
