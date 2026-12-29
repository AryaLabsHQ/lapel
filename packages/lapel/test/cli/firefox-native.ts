import assert from "node:assert/strict"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openFirefox } from "../../src/cli/firefox/extension.ts"
import { controls, openPage, scenario } from "../../src/cli/firefox/native.ts"

const id = "controls@lapel.example"
const menus = [
  { name: "capture", contexts: ["page", "frame"] },
  { name: "selected", contexts: ["selection"] },
]
using project = mkdtempDisposableSync(join(tmpdir(), "lapel-firefox-native-"))
writeFileSync(
  join(project.path, "manifest.json"),
  JSON.stringify({
    manifest_version: 3,
    name: "Native controls",
    version: "1",
    browser_specific_settings: { gecko: { id, strict_min_version: "153.0" } },
    permissions: ["storage", "activeTab", "scripting"],
    commands: {
      capture: { description: "Capture", suggested_key: { default: "Alt+Shift+Y" } },
      functionKey: { description: "Function", suggested_key: { default: "F8" } },
      commandAlias: { description: "Command", suggested_key: { default: "Command+Shift+U" } },
      macAlias: { description: "MacCtrl", suggested_key: { default: "MacCtrl+Shift+L" } },
      combined: { description: "Combined", suggested_key: { default: "Ctrl+Alt+K" } },
    },
    background: { scripts: ["background.js"] },
    action: { default_popup: "popup.html" },
  }),
)
writeFileSync(
  join(project.path, "background.js"),
  `
  browser.commands.onCommand.addListener(command => {
    browser.storage.local.set({command: {version:1,value:command}})
  })
`,
)
writeFileSync(
  join(project.path, "popup.html"),
  '<!doctype html><button id="capture">Capture</button><button id="pick">Pick</button><script src="popup.js"></script>',
)
writeFileSync(
  join(project.path, "popup.js"),
  `
  document.querySelector("#pick").addEventListener("click",async()=>{
    const [tab] = await browser.tabs.query({active:true,currentWindow:true})
    await browser.scripting.executeScript({
      target:{tabId:tab.id},
      func:()=>{
        const target=document.querySelector("p")
        target.id="ready"
        target.addEventListener("click",event=>{
          if (event.isTrusted) target.dataset.clicks=String(Number(target.dataset.clicks || 0)+1)
        })
      },
    })
    setTimeout(()=>window.close(), 450)
  })
  const {local,session,sync} = browser.storage
  document.querySelector("#capture").addEventListener("click", async event => {
    await session.set({saved:true})
    await sync.set({saved:true})
    const saved = (await session.get("saved")).saved && (await sync.get("saved")).saved
    await local.set({click: {version:1,value:event.isTrusted && saved}})
  })
`,
)

await using installation = await openFirefox(id, true, true)
const { firefox } = installation
await installation.install(project.path)
const wrong = await controls(firefox, "other@lapel.example")
await assert.rejects(wrong.clearStorage(), /identity changed/)
const ui = await controls(firefox, id)
{
  await using driver = await scenario(firefox, id, menus)
  const step = driver.step
  await assert.rejects(step({ op: "popup.open", popup: "Panel" }), /page.open first/)
  await step({
    op: "page.open",
    html: '<p>Parent</p><iframe id="frame" srcdoc="<p>Child</p>"></iframe>',
  })
  async function probe(frame?: string) {
    const result = await step({ op: "page.expectAttached", selector: "p", ...(frame && { frame }) })
    assert.equal(result.mode, "browser")
    assert.equal(result.mechanism, "bidi")
    assert.ok(result.probe && result.probe > 0)
    return result.probe
  }
  const parent = await probe()
  const child = await probe("#frame")
  assert.notEqual(parent, child)
  assert.equal(await probe("iframe"), child)
  await step({
    op: "page.navigate",
    html: '<p>Another</p><iframe id="frame" srcdoc="<p>Child</p>"></iframe>',
  })
  assert.notEqual(await probe(), parent)
  assert.notEqual(await probe("#frame"), child)
  await assert.rejects(
    step({ op: "keyboard.press", command: "capture", keys: "Alt+Shift+X" }),
    /shortcut unavailable/,
  )
  await assert.rejects(
    step({ op: "page.expectAbsent", selector: "button", frame: "#missing" }),
    /srcdoc frame/,
  )
  await assert.rejects(
    step({
      op: "menu.choose",
      menu: "selected",
      kind: "selection",
      selector: "p",
      frame: "#frame",
    }),
    /visible selection/,
  )
  await assert.rejects(
    step({ op: "menu.choose", menu: "capture", kind: "page", selector: "p", frame: "#frame" }),
    /Wrong menu context/,
  )
  await step({ op: "page.selectText", selector: "p", frame: "#frame" })
  await assert.rejects(
    step({ op: "menu.choose", menu: "capture", kind: "selection", selector: "p", frame: "#frame" }),
    /unavailable for this context/,
  )
  await step({ op: "background.terminate" })
  await step({ op: "background.terminate" })
  for (const [command, keys] of [
    ["capture", "Shift+Alt+Y"],
    ["functionKey", "F8"],
    ["commandAlias", "Command+Shift+U"],
    ["macAlias", "MacCtrl+Shift+L"],
    ["combined", "Ctrl+Alt+K"],
  ] as const) {
    await step({ op: "keyboard.press", command, keys })
    await step({ op: "background.expectRunning" })
    await step({ op: "storage.expect", key: "command", record: { version: 1, value: command } })
  }
  await assert.rejects(step({ op: "popup.click", selector: "button" }), /No Firefox action popup/)
  await step({ op: "popup.open", popup: "Panel" })
  await assert.rejects(
    step({ op: "popup.click", selector: "button" }),
    /Ambiguous Firefox popup selector/,
  )
  await assert.rejects(step({ op: "page.click", selector: "p" }), /foreground/)
  await assert.rejects(step({ op: "keyboard.press", command: "capture" }), /foreground/)
  assert.equal(await ui.hasPopup(), true)
  await step({ op: "popup.click", selector: "#capture" })
  await step({ op: "storage.expect", key: "click", record: { version: 1, value: true } })
  await step({ op: "popup.close" })
  await ui.dismissPopup()
  // The picker appears before its popup finishes closing. An immediate click
  // must wait for focus and reach the selected page exactly once.
  await step({ op: "popup.open", popup: "Panel" })
  await step({ op: "popup.click", selector: "#pick" })
  await step({ op: "page.expectAttached", selector: "#ready" })
  assert.equal(await ui.hasPopup(), true)
  await step({ op: "page.click", selector: "#ready" })
  await step({ op: "page.expectAttached", selector: '#ready[data-clicks="1"]' })
  assert.equal(await ui.hasPopup(), false)
  // Another foreground tab must not receive the fixture's input.
  await using _other = await openPage(firefox, "<button>Other tab</button>")
  await assert.rejects(step({ op: "page.click", selector: "p" }), /foreground/)
  await assert.rejects(step({ op: "keyboard.press", command: "capture" }), /foreground/)
  await assert.rejects(step({ op: "popup.open", popup: "Panel" }), /foreground/)
  await assert.rejects(
    step({ op: "menu.choose", menu: "capture", kind: "page", selector: "p" }),
    /foreground/,
  )
  assert.deepEqual(await ui.readStorage("command"), { version: 1, value: "combined" })
}
{
  await using _driver = await scenario(firefox, id, menus)
  assert.equal(await ui.readStorage("click"), null)
  assert.equal(await ui.hasPopup(), false)
  await using page = await openPage(firefox, "<p>New scenario</p>")
  await ui.openPopup(page)
  assert.deepEqual(
    await ui.popup("Promise.all([browser.storage.session.get(), browser.storage.sync.get()])"),
    [{}, {}],
  )
  await ui.closePopup()
  // A popup can close itself at any moment, also right after a check found it open.
  let race = false
  const racing = await controls(
    {
      ...firefox,
      async evaluate(context, expression) {
        const result = await firefox.evaluate(context, expression)
        if (race) {
          race = false
          await ui.dismissPopup()
        }
        return result
      },
    },
    id,
  )
  await racing.openPopup(page)
  race = true
  await racing.closePopup()
  assert.equal(race, false)
  assert.equal(await ui.hasPopup(), false)
}
console.log(
  `Firefox ${firefox.version} rejected invalid targets and recorded a trusted popup click`,
)
