import assert from "node:assert/strict"
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { chromeScenario } from "../../src/cli/browser-chrome.ts"
import { launchBrowser } from "../../src/cli/dev/index.ts"
import { runChrome } from "../../src/cli/tests.ts"

const scratch = join(import.meta.dir, "../../../../.lapel")
mkdirSync(scratch, { recursive: true })
using tmp = mkdtempDisposableSync(join(scratch, "popup-"))
function write(name: string, body: string) {
  writeFileSync(join(tmp.path, name), body)
}
write(
  "manifest.json",
  JSON.stringify({
    manifest_version: 3,
    name: "Test layers",
    version: "1",
    permissions: ["storage", "activeTab", "scripting", "clipboardWrite"],
    background: { service_worker: "worker.js" },
    action: { default_popup: "popup.html" },
  }),
)
write("worker.js", "chrome.runtime.onInstalled.addListener(() => {})")
write("popup.html", '<button>Copy</button><output></output><script src="popup.js"></script>')
write(
  "popup.js",
  `
  document.querySelector("button").onclick = async () => {
    const [tab] = await chrome.tabs.query({active:true,currentWindow:true})
    const [result] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>{
      if (document.body.dataset.used) return "dirty"
      document.body.dataset.used = "yes"
      return document.body.textContent
    }})
    const {used} = await chrome.storage.local.get("used")
    await chrome.storage.local.set({used:true})
    await navigator.clipboard.writeText("isolated clipboard test")
    document.querySelector("output").textContent = used ? "dirty" : result.result
  }
`,
)
const entry = join(tmp.path, "extension.ts")
write("extension.ts", "")
function register(text: string, attempts = 1) {
  write(
    "lapel.tests.ts",
    `
    import { chrome } from "@lapeljs/core/testing"
    export default [chrome("Panel/CopyPage",import.meta.url,{
      html:"<body>Fresh fixture</body>", click:"button",
      expect:{selector:"output",text:${JSON.stringify(text)}, clipboardAttempts:${attempts}}
    })]
  `,
  )
}
await using context = await launchBrowser(true)
const browser = context.browser()
assert.ok(browser)
const session = await browser.newBrowserCDPSession()
const { id: extensionId } = await session.send("Extensions.loadUnpacked", { path: tmp.path })
{
  await using scenario = await chromeScenario(context, extensionId, undefined, [])
  await scenario.step({ op: "page.open", html: "<p>Worker lifecycle</p>" })
  await scenario.step({ op: "background.expectRunning" })
  await scenario.step({ op: "background.terminate" })
  await scenario.step({ op: "background.terminate" })
}
const id = "Panel/CopyPage"
const run = (dev = false) =>
  runChrome({ entry, id, context, extensionId, revision: "current", dev })
const tabs = context.pages().length
register("Fresh fixture")
for (let i = 0; i < 2; i++) {
  const result = await run()
  assert.equal(result.passed, 1, JSON.stringify(result))
  assert.equal(result.clipboardAttempts, 1)
  assert.equal(context.pages().length, tabs)
}
const stale = await run(true)
assert.equal(stale.stale, true)
assert.equal(stale.clipboardAttempts, 0)
register("Fresh fixture", 2)
assert.equal((await run()).failed, 1)
register("Never present")
const failure = await run()
assert.equal(failure.failed, 1)
assert.equal(failure.clipboardAttempts, 1)
assert.equal(context.pages().length, tabs)
console.log(
  "Chrome reused the extension with fresh documents, cleared state, one clipboard attempt and independent assertions",
)
