import assert from "node:assert/strict"
import { existsSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { zipSync } from "fflate"
import { openBrowser, type StepObservation } from "../../src/cli/browser-driver.ts"
import type { TestRef } from "../../src/cli/protocol.ts"
import type { Catalog } from "../../src/cli/report.ts"
import { digest } from "../../src/cli/revision.ts"
import { type BrowserStep, Refused } from "../../src/testing/protocol.ts"
import { files } from "./lifecycle-project.ts"

// Run inside the disposable Chromium image with --network none.
assert.equal(process.platform, "linux")
assert(existsSync("/.dockerenv"))
assert.deepEqual(Object.keys(networkInterfaces()), ["lo"])

const origin = "https://site.fixture.test"
const elsewhere = "https://elsewhere.fixture.test"
const nodes: typeof Catalog.Type.nodes = [
  { id: "NewTab", type: "Chrome.NewTab", uses: [], permissions: [] },
  { id: "Panel", type: "Browser.Popup", uses: [{ id: "Panel/Shortcuts" }], permissions: [] },
  { id: "Panel/Shortcuts", type: "Browser.PopupCommand", uses: [], permissions: [] },
]

using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-lifecycle-"))
const { "extension.ts": _entry, ...current } = files
const unpacked = join(scratch.path, "current")
for (const [file, body] of Object.entries(current)) await Bun.write(join(unpacked, file), body)

type Step = BrowserStep | { readonly refused: BrowserStep; readonly reason?: string }

/** Drive one installed case and return what each step reported. */
async function installed(name: string, uses: string[], steps: Step[], previous?: string) {
  const ref: TestRef = {
    id: "Panel",
    layer: "browser",
    file: "lapel.tests.ts",
    name,
    uses,
    covers: ["Panel/Shortcuts"],
    installation: {
      network: "offline",
      origins: [origin, elsewhere],
      ...(previous && { previous: { sha256: previous } }),
    },
  }
  const started = performance.now()
  await using session = await openBrowser("chrome", unpacked, false, [], [ref])
  await using driver = await session.scenario(ref, nodes)
  const results: ({ op: string } & StepObservation)[] = []
  for (const step of steps) {
    if ("refused" in step) {
      await assert.rejects(
        driver.step(step.refused),
        (error) =>
          step.reason === undefined || (error instanceof Refused && error.reason === step.reason),
      )
      continue
    }
    const result = await driver.step(step).catch((error: Error) => {
      throw new Error(`${name}: ${JSON.stringify(step)}`, { cause: error })
    })
    results.push({ op: step.op, ...result })
  }
  console.log(`${name}: ${results.length} steps, ${Math.round(performance.now() - started)} ms`)
  return (op: string) => results.filter((result) => result.op === op)
}

const page = { op: "page.open", url: `${origin}/`, html: "<h1>Fixture</h1>" } as const
const open = { op: "popup.open", popup: "Panel" } as const
const closed = { mode: "browser", mechanism: "cdp", closed: "same-task" } as const
const tab = { token: 1 }

async function documents() {
  const seen = await installed(
    "documents",
    ["page", "browser", "popup"],
    [
      {
        op: "page.open",
        url: `${origin}/tea.json`,
        body: '{"tea":true}',
        contentType: "application/json",
      },
      { op: "page.expectText", selector: "pre", text: '{"tea":true}' },
      { op: "page.expectAttached", selector: "pre" },
      { op: "page.expectAttached", selector: "lapel-seen[data-visits='1']" },
      { op: "page.press", key: "Mod+Shift+k" },
      { op: "page.expectAttached", selector: 'lapel-seen[data-key="Control+Shift+K true" i]' },
      { op: "page.reload" },
      { op: "page.expectAbsent", selector: "lapel-seen[data-key]" },
      { op: "page.expectText", selector: "#shadow", text: "https: application/json" },
      {
        op: "page.navigate",
        url: `${origin}/missing`,
        body: "<h1>No</h1>",
        contentType: "text/html",
        status: 404,
        headers: { "content-security-policy": "sandbox" },
      },
      { op: "page.expectText", selector: "h1", text: "No" },
      { op: "page.back", fromCache: true },
      { op: "page.expectAttached", selector: "lapel-seen[data-visits=restored]" },
      { op: "page.navigate", url: `${origin}/next`, html: "<h1>Next</h1>" },
      { op: "page.navigate", url: `${origin}/last`, html: "<h1>Last</h1>" },
      { op: "page.back" },
      { op: "page.expectText", selector: "h1", text: "Next" },
      open,
      { op: "page.expectText", selector: "h1", text: "Next" },
      { op: "popup.expectText", selector: "#status", text: "ready" },
      { op: "popup.close" },
      {
        refused: { op: "browser.restart" },
        reason: "An installed scenario cannot restart its browser.",
      },
    ],
  )
  // The script added its element. Chrome's own viewer supplied the pre.
  assert.deepEqual(
    seen("page.expectAttached").map((step) => "changed" in step && step.changed),
    [false, true, true, false],
  )
  assert.partialDeepStrictEqual(seen("page.back")[0], { cached: true })
  await installed(
    "uncached",
    ["page"],
    [
      page,
      { op: "page.navigate", url: `${origin}/next`, html: "<h1>Next</h1>" },
      { op: "page.back" },
      { op: "page.expectText", selector: "h1", text: "Fixture" },
      { op: "page.navigate", url: `${origin}/last`, html: "<h1>Last</h1>" },
      {
        refused: { op: "page.back", fromCache: true },
        reason: "Declare BrowserTest.Browser to keep Chrome's back/forward cache.",
      },
    ],
  )
}

/** A page that Chrome brings back, from its cache or not, still serves its own origin. */
async function origins() {
  const data = `${origin}/data`
  const first = { ...page, responses: [{ url: data, json: { tea: true } }] }
  const second = { op: "page.navigate", url: `${elsewhere}/`, html: "<h1>Elsewhere</h1>" } as const
  for (const uses of [["page", "browser"], ["page"]]) {
    const cached = uses.includes("browser")
    const back = { op: "page.back", ...(cached && { fromCache: true as const }) } as const
    const seen = await installed(cached ? "cached origins" : "loaded origins", uses, [
      first,
      second,
      back,
      { op: "page.fetch", url: data },
      { op: "page.permission", permission: { name: "notifications", state: "granted" } },
      { op: "page.history", kind: "pushState", url: `${origin}/moved` },
      { op: "page.fetch", url: data },
      second,
      back,
      { op: "page.fetch", url: data },
      { op: "page.history", kind: "back", url: `${origin}/` },
      { op: "page.expectText", selector: "h1", text: "Fixture" },
    ])
    assert.partialDeepStrictEqual(seen("page.back"), [{ cached }, { cached }])
  }
}

async function popup() {
  const uses = ["page", "popup", "storage"]
  const seen = await installed("popup", uses, [
    page,
    open,
    { op: "popup.fault", fault: 1, action: "refuse", limit: "Space" },
    { op: "popup.click", selector: "#pin" },
    { op: "popup.fault", fault: 1, action: "expect" },
    { op: "popup.expectText", selector: "#status", text: "Resource::kQuotaBytes quota exceeded" },
    { op: "storage.expectAbsent", key: "pinned" },
    { op: "popup.fault", fault: 1, action: "recover" },
    { op: "page.expectAbsent", selector: "lapel-seen[pinned]" },
    { op: "popup.click", selector: "#pin" },
    { op: "page.expectAttached", selector: "lapel-seen[pinned=pin]" },
    { op: "popup.click", selector: "#stop", command: "Panel/Shortcuts", close: true },
    { op: "storage.expectRaw", key: "pinned", path: [], expected: "stop" },
    open,
    { op: "popup.click", selector: "#timer", close: true },
    { op: "storage.expectRaw", key: "pinned", path: [], expected: "stop" },
    open,
    { op: "popup.click", selector: "#shortcuts", command: "Panel/Shortcuts" },
    { op: "popup.expectShortcutSettings" },
    { op: "popup.close" },
  ])
  assert.partialDeepStrictEqual(seen("popup.click"), [
    { mechanism: "fixture" },
    { mechanism: "fixture" },
    closed,
    closed,
    { mechanism: "cdp" },
  ])
  assert.partialDeepStrictEqual(seen("popup.expectShortcutSettings")[0], { changed: true })
}

async function newTab() {
  const editor = { selector: "#editor" }
  const control = { op: "newTab.control", ...tab } as const
  await installed(
    "new tab",
    ["newTab", "storage"],
    [
      { op: "newTab.open", newTab: "NewTab", ...tab },
      { op: "newTab.expectAttached", ...tab, selector: "body[data-ready]" },
      { op: "newTab.fault", ...tab, fault: 1, action: "refuse", limit: "Space" },
      { op: "newTab.reload", ...tab },
      { ...control, control: { kind: "type", locator: editor, text: "abc" } },
      { op: "newTab.fault", ...tab, fault: 1, action: "expect" },
      {
        ...control,
        control: {
          kind: "expectVisible",
          locator: { role: "alert", name: "Not saved: Resource::kQuotaBytes quota exceeded" },
        },
      },
      { op: "newTab.fault", ...tab, fault: 1, action: "recover" },
      { ...control, control: { kind: "press", locator: editor, key: "End" } },
      { ...control, control: { kind: "press", key: "d" } },
      { ...control, control: { kind: "expectText", locator: editor, text: "abcd" } },
      { op: "storage.expectRaw", key: "note", path: [], expected: "abcd" },
      { op: "newTab.dialog", ...tab, answer: "Ada" },
      { op: "newTab.click", ...tab, selector: "#name" },
      { op: "newTab.expectText", ...tab, selector: "#answer", text: "Ada" },
      { op: "newTab.media", ...tab, media: { colorScheme: "dark" } },
      { op: "newTab.expectText", ...tab, selector: "#scheme", text: "dark", contains: true },
      { op: "newTab.fillRecovery", ...tab },
      { op: "newTab.click", ...tab, selector: "#dark", close: true },
      { op: "storage.expectRaw", key: "theme", path: [], expected: "dark" },
      { op: "newTab.open", newTab: "NewTab", token: 2 },
      { op: "newTab.leave", token: 2 },
      { refused: { op: "newTab.reload", token: 2 }, reason: "This new tab is not open." },
    ],
  )
}

/** The earlier package has a worker and this one has none. Its data must follow. */
async function upgrade() {
  const manifest = JSON.parse(files["manifest.json"])
  const previous = zipSync({
    "manifest.json": Buffer.from(
      JSON.stringify({ ...manifest, version: "0.9", background: { service_worker: "old.js" } }),
    ),
    "old.js": Buffer.from("chrome.runtime.onMessage.addListener(() => {})"),
    "newtab.html": Buffer.from("<p>Earlier</p>"),
    "popup.html": Buffer.from("<p>Earlier</p>"),
    "content.js": Buffer.from("void 0"),
  })
  const archive = join(scratch.path, "previous.zip")
  writeFileSync(archive, previous)
  process.env.LAPEL_PREVIOUS_ZIP = archive
  await installed(
    "workerless upgrade",
    ["extension", "page", "popup", "newTab", "storage"],
    [
      { op: "extension.installPrevious" },
      { op: "storage.seed", values: { note: "earlier note" } },
      { op: "storage.checkpoint", token: 1, keys: ["note"] },
      page,
      open,
      { op: "popup.expectText", selector: "p", text: "Earlier" },
      { op: "popup.close" },
      { op: "extension.upgrade" },
      { op: "extension.expectSameId" },
      { op: "storage.expectUnchanged", token: 1, millis: 0 },
      page,
      { op: "page.expectAttached", selector: "lapel-seen" },
      open,
      { op: "popup.expectText", selector: "#status", text: "ready" },
      { op: "popup.close" },
      { op: "page.reload" },
      { op: "newTab.open", newTab: "NewTab", ...tab },
      { op: "newTab.expectText", ...tab, selector: "#editor", text: "earlier note" },
    ],
    digest(previous),
  )
}

const cases = [documents, origins, popup, newTab, upgrade]
// The upgrade is the only case that reads the process environment.
const results = await Promise.allSettled(cases.map((run) => run()))
const failed = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
if (failed.length) throw new AggregateError(failed, "Installed lifecycle cases failed")
console.log("Installed lifecycle operations passed")
