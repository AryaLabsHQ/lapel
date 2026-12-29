// One small extension with an editor in its new tab, a popup and an automatic script.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type BrowserSession, openBrowser } from "../../src/cli/browser-driver.ts"
import { sourceRevision } from "../../src/cli/revision.ts"
import { runTests, testRefs } from "../../src/cli/tests.ts"

// The first ones save in the click's own task or as the page closes. The others are too late.
export const keptTasks = ["promises", "stopped", "mirror", "leaving-mirror"]
export const lostTasks = ["timer", "wait", "reply", "message", "channel", "ask", "late-mirror"]
const tasks = [...keptTasks, ...lostTasks]
const taskHandlers = (save: string) => `
    const keep = ${save}
    const mirror = (id) => localStorage.setItem("kept", id)
    let leaving
    addEventListener("pagehide", () => {
      if (leaving) mirror(leaving)
    })
    const tasks = {
      promises: async () => { for (let i = 0; i < 20; i++) await undefined; keep("promises") },
      stopped: async (event) => { event.stopImmediatePropagation(); for (let i = 0; i < 20; i++) await undefined; keep("stopped") },
      mirror: () => mirror("mirror"),
      "leaving-mirror": () => { leaving = "leaving-mirror" },
      timer: () => setTimeout(() => keep("timer")),
      wait: async () => { await fetch("manifest.json"); keep("wait") },
      reply: async () => { await chrome.storage.local.get(); keep("reply") },
      message: async () => { keep(await chrome.runtime.sendMessage("message")) },
      channel: () => { const { port1, port2 } = new MessageChannel(); port1.onmessage = () => keep("channel"); port2.postMessage(0) },
      ask: () => setTimeout(() => chrome.runtime.sendMessage({ pinned: "ask", theme: "ask" })),
      "late-mirror": () => setTimeout(() => mirror("late-mirror")),
    }
    for (const [id, run] of Object.entries(tasks)) $(id).addEventListener("click", run)`

const manifest = {
  manifest_version: 3,
  name: "Lifecycle",
  version: "1",
  permissions: ["storage"],
  action: { default_popup: "popup.html" },
  chrome_url_overrides: { newtab: "newtab.html" },
  content_scripts: [
    { matches: ["*://*.fixture.test/*"], js: ["content.js"], run_at: "document_idle" },
  ],
}

// Answers a page, or saves what the page sends.
const worker = {
  "manifest.json": JSON.stringify({ ...manifest, background: { service_worker: "worker.js" } }),
  "worker.js": `chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (typeof message === "string") reply(message)
    else chrome.storage.local.set(message)
  })`,
}

export const files = {
  "extension.ts": "",
  "manifest.json": JSON.stringify(manifest),
  // The page's address says how often this document's script ran.
  "content.js": `
    const seen = document.createElement("lapel-seen")
    seen.attachShadow({ mode: "open" }).innerHTML = "<p id=shadow>" + location.protocol + " " + document.contentType + "</p>"
    seen.dataset.visits = "1"
    document.documentElement.append(seen)
    addEventListener("pageshow", (event) => { if (event.persisted) seen.dataset.visits = "restored" })
    addEventListener("keydown", (event) => {
      seen.dataset.key = [event.ctrlKey && "Control", event.metaKey && "Meta", event.shiftKey && "Shift", event.key].filter(Boolean).join("+") + " " + event.isTrusted
    })
    chrome.storage.local.onChanged.addListener((changes) => {
      if (changes.pinned) seen.setAttribute("pinned", changes.pinned.newValue)
    })
  `,
  "newtab.html": `<!doctype html><title>Tab</title>
    <div id="editor" contenteditable="true" role="textbox" aria-label="Note" style="min-height:40px"></div>
    <button id="dark">Dark</button> <button id="late">Late</button>
    <button id="name">Name</button> <button id="sure">Sure</button> <button id="say">Say</button>
    <label><input type="checkbox" id="wide"> Wide</label>
    <a href="https://example.test/help">Help</a>
    <p id="answer"></p> <p id="theme">light</p> <p id="scheme"></p> <p id="label"></p>
    <p id="keys"></p> <p id="kept"></p>
    <p>${tasks.map((task) => `<button id="${task}">${task}</button>`).join(" ")}</p>
    <div id="alert" role="alert" hidden></div>
    <script src="newtab.js"></script>`,
  "newtab.js": `
    const $ = (id) => document.getElementById(id)
    const editor = $("editor")
    let failed
    const fail = (error, area) => { failed = area; $("alert").hidden = false; $("alert").textContent = "Not saved: " + error.message }
    const save = async (area, values) => {
      try { await chrome.storage[area].set(values); if (failed === area) $("alert").hidden = true } catch (error) { fail(error, area) }
    }
    chrome.storage.local.get(["note", "theme", "wide"]).then(({ note, theme, wide }) => {
      editor.textContent = localStorage.getItem("draft") ?? note ?? ""
      $("theme").textContent = theme ?? "light"
      $("wide").checked = !!wide
      document.body.dataset.ready = ""
    })
    // An editor such as ProseMirror restores its own selection shortly after focus.
    editor.addEventListener("focus", () => setTimeout(() => {
      getSelection().collapse(editor.firstChild ?? editor, 0)
    }, 20))
    let saving
    editor.addEventListener("input", () => {
      try { localStorage.setItem("draft", editor.textContent) } catch (error) { fail(error) }
      clearTimeout(saving)
      saving = setTimeout(() => save("local", { note: editor.textContent }), 400)
    })
    addEventListener("keydown", (event) => { $("keys").textContent = String(event.isTrusted) })
    addEventListener("pagehide", () => { try { localStorage.setItem("left", "yes") } catch {} })
    $("dark").addEventListener("click", () => { $("theme").textContent = "dark"; save("local", { theme: "dark" }); save("sync", { theme: "dark" }) })
    $("late").addEventListener("click", async () => { await fetch("manifest.json"); await new Promise((r) => setTimeout(r)); save("local", { theme: "late" }) })
    $("kept").textContent = localStorage.getItem("kept") ?? "nothing"
    ${taskHandlers('(id) => save("local", { theme: id })')}
    $("wide").addEventListener("change", (event) => save("local", { wide: event.target.checked }))
    $("name").addEventListener("click", () => { $("answer").textContent = String(prompt("Name")) })
    $("sure").addEventListener("click", () => { $("answer").textContent = String(confirm("Sure?")) })
    $("say").addEventListener("click", () => { alert("Hello"); $("answer").textContent = "said" })
    const media = () => { $("scheme").textContent = (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") + " " + (matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduced" : "full") }
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", media)
    matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", media)
    media()
    // Chrome's own session restore brings back sessionStorage. A fresh tab has none.
    if (!sessionStorage.label) sessionStorage.label = "tab " + (localStorage.count = Number(localStorage.count ?? 0) + 1)
    $("label").textContent = sessionStorage.label
  `,
  "popup.html": `<!doctype html><title>Popup</title><style>body{width:320px}</style>
    <button id="pin">Pin</button> <button id="stop">Stop</button> <button id="stopnow">Stop now</button>
    <button id="self">Self</button> <button id="dodge">Dodge</button> <button id="throws">Throws</button>
    <p id="kept"></p> ${tasks.map((task) => `<button id="${task}">${task}</button>`).join(" ")}
    <label><input type="checkbox" id="check"> Check</label>
    <form id="form"><button id="submit">Submit</button></form>
    <span id="host"></span>
    <button id="shortcuts">Shortcuts</button> <button id="idle">Idle</button>
    <div style="position:relative"><button id="under">Under</button><i id="over" style="position:absolute;inset:0;background:red"></i></div>
    <p id="status">ready</p><div style="height:1500px"></div>
    <button id="gesture">Gesture</button> <button id="gesture">Second</button><script src="popup.js"></script>`,
  "popup.js": `
    const $ = (id) => document.getElementById(id)
    const save = (value) => chrome.storage.local.set({ pinned: value }).then(() => { $("status").textContent = "saved" }, (error) => { $("status").textContent = error.message })
    $("pin").addEventListener("click", () => save("pin"))
    $("stop").addEventListener("click", (event) => { event.stopPropagation(); save("stop") })
    $("stopnow").addEventListener("click", (event) => { event.stopImmediatePropagation(); save("stopnow") })
    $("kept").textContent = localStorage.getItem("kept") ?? "nothing"
    ${taskHandlers("save")}
    $("throws").addEventListener("click", () => { save("throws"); throw new Error("broken") })
    $("dodge").addEventListener("mousedown", () => $("dodge").remove())
    $("self").addEventListener("click", () => { save("self").then(() => window.close()) })
    $("check").addEventListener("change", () => save("check"))
    $("form").addEventListener("submit", (event) => { event.preventDefault(); save("submit") })
    $("gesture").addEventListener("click", (event) => { $("status").textContent = (event.isTrusted ? "trusted" : "scripted") + (navigator.userActivation.isActive ? " active" : "") })
    $("over").addEventListener("click", () => { $("status").textContent = "wrong element" })
    const root = $("host").attachShadow({ mode: "open" })
    root.innerHTML = "<button id=inner>Inner</button>"
    root.firstChild.addEventListener("click", (event) => { event.stopPropagation(); save("inner") })
    $("shortcuts").addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }))
  `,
}

const header = `
  import * as Chrome from "@lapeljs/core/chrome"
  import { BrowserTest as T } from "@lapeljs/core/testing"
  import { Effect, Schema } from "effect"
  const { NewTab: tabs, Popup: popups, Page: pages, Storage, Browser } = T
  const Tab = Chrome.NewTab("NewTab", { title: "Tab", entry: "./newtab.ts" })
  const Panel = Chrome.Popup("Panel", { title: "Popup", entry: "./popup.ts" })
  const Commands = Panel.commands(
    Schema.String,
    { Shortcuts: { uses: {}, run: () => Effect.succeed("ok") } },
    { onDefect: () => "failed" },
  )
  const scenario = (name, target, uses, run, options) =>
    T.scenario(name, { source: import.meta.url, target, uses, run: (s) => Effect.scoped(Effect.gen(() => run(s))), ...options })
`

export type Outcome = string | { readonly operation: string; readonly reason: string }

const root = join(import.meta.dir, "../../../..")

// The runner keeps driver errors out of its receipt, because they can hold page data.
// This fixture has none, so show why a case failed.
function explained(browser: BrowserSession, passes: (name: string) => boolean): BrowserSession {
  return {
    ...browser,
    async scenario(test, nodes) {
      const name = test?.name ?? ""
      async function explain<A>(run: () => PromiseLike<A>) {
        try {
          return await run()
        } catch (error) {
          if (passes(name)) console.log(name, error)
          throw error
        }
      }
      const driver = await explain(() => browser.scenario(test, nodes))
      return {
        step: (step) => explain(() => driver.step(step)),
        [Symbol.asyncDispose]: () => explain(() => driver[Symbol.asyncDispose]()),
      }
    },
  }
}

/** Run one group of cases in its own browser and profile. */
export async function group(
  name: string,
  cases: string,
  expected: Readonly<Record<string, Outcome>>,
  /**
   * Give the browser the extension's folder through a link, or a folder with no extension.
   * The extension has no worker unless this asks for one.
   */
  variant?: "linked" | "empty" | "worker",
) {
  mkdirSync(join(root, ".lapel"), { recursive: true })
  using scratch = mkdtempDisposableSync(join(root, ".lapel", `lifecycle-${name}-`))
  const built = { ...files, ...(variant === "worker" && worker) }
  for (const [file, body] of Object.entries(built)) writeFileSync(join(scratch.path, file), body)
  writeFileSync(join(scratch.path, "lapel.tests.ts"), `${header}\nexport default [${cases}]\n`)
  const entry = join(scratch.path, "extension.ts")
  const started = performance.now()
  const tests = await testRefs(entry)
  const unpacked =
    variant === "linked" || variant === "empty" ? join(scratch.path, variant) : scratch.path
  if (variant === "linked") symlinkSync(scratch.path, unpacked)
  if (variant === "empty") mkdirSync(unpacked)
  await using browser = await openBrowser("chrome", unpacked, false, [], tests)
  const session = explained(browser, (test) => expected[test] === "passed")
  const revision = sourceRevision(entry)
  const outcomes: Record<string, Outcome> = {}
  const steps: Record<string, readonly { op: string }[]> = {}
  for (const id of new Set(tests.map((test) => test.id))) {
    const receipt = await runTests({ entry, session, revision, tests, id, layer: "browser" })
    for (const [index, item] of (receipt.scenarios ?? []).entries()) {
      outcomes[item.name] = item.refusal ?? item.session ?? item.failedStep ?? item.status
      steps[item.name] = item.steps
      if (item.status !== "passed" && expected[item.name] === "passed")
        console.log(
          name,
          item.name,
          JSON.stringify(receipt.failures?.find((f) => f.case === index + 1)),
        )
    }
  }
  assert.deepEqual(outcomes, expected)
  console.log(`${name}: ${tests.length} cases, ${Math.round(performance.now() - started)} ms`)
  return steps
}
