import assert from "node:assert/strict"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openFirefox } from "../../src/cli/firefox/extension.ts"
import { controls, scenario } from "../../src/cli/firefox/native.ts"

const id = "controls@lapel.example"
using project = mkdtempDisposableSync(join(tmpdir(), "lapel-firefox-native-"))
writeFileSync(
  join(project.path, "manifest.json"),
  JSON.stringify({
    manifest_version: 3,
    name: "Native controls",
    version: "1",
    browser_specific_settings: { gecko: { id, strict_min_version: "153.0" } },
    permissions: ["storage"],
    commands: { capture: { description: "Capture", suggested_key: { default: "Alt+Shift+Y" } } },
    action: { default_popup: "popup.html" },
  }),
)
writeFileSync(
  join(project.path, "popup.html"),
  '<!doctype html><button>Capture</button><script src="popup.js"></script>',
)
writeFileSync(
  join(project.path, "popup.js"),
  `
  document.querySelector("button").addEventListener("click", event => {
    browser.storage.local.set({ click: { version: 1, value: event.isTrusted } })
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
  await using driver = await scenario(firefox, id)
  const step = driver.step
  await assert.rejects(step({ op: "popup.open", popup: "Panel" }), /Expected Firefox fixture/)
  await step({
    op: "page.open",
    html: '<p>Parent</p><iframe id="frame" srcdoc="<p>Child</p>"></iframe>',
  })
  const probe = { op: "page.expectAttached", selector: "p" } as const
  const parent = await step(probe)
  const child = await step({ ...probe, frame: "#frame" })
  assert.ok(parent && child && parent !== child)
  assert.equal(await step({ ...probe, frame: "iframe" }), child)
  await step({
    op: "page.navigate",
    html: '<p>Another</p><iframe id="frame" srcdoc="<p>Child</p>"></iframe>',
  })
  assert.notEqual(await step(probe), parent)
  assert.notEqual(await step({ ...probe, frame: "#frame" }), child)
  await assert.rejects(
    step({ op: "keyboard.press", command: "capture", keys: "Alt+Shift+X" }),
    /shortcut unavailable/,
  )
  await assert.rejects(
    step({ op: "page.expectAbsent", selector: "button", frame: "#missing" }),
    /srcdoc frame/,
  )
  await assert.rejects(
    step({ op: "menu.choose", menu: "capture", kind: "selection", selector: "p", frame: "#frame" }),
    /visible selection/,
  )
  await assert.rejects(
    step({ op: "menu.choose", menu: "capture", kind: "page", selector: "p", frame: "#frame" }),
    /Wrong menu context/,
  )
  await assert.rejects(step({ op: "popup.click", selector: "button" }), /No Firefox action popup/)
  await step({ op: "popup.open", popup: "Panel" })
  await step({ op: "popup.click", selector: "button" })
  await step({ op: "storage.expect", key: "click", record: { version: 1, value: true } })
  await step({ op: "popup.close" })
}
{
  await using _driver = await scenario(firefox, id)
  assert.equal(await ui.readStorage("click"), null)
  assert.equal(await ui.hasPopup(), false)
}
console.log(
  `Firefox ${firefox.version} rejected invalid targets and recorded a trusted popup click`,
)
