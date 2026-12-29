import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { build, plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect, type Scope } from "effect"
import page from "./new-tab-page.ts"
import * as Resources from "./new-tab-resources.ts"

const { Background, Bare, NewTab, Panel, Recorder, Settings, Unused, Visits, Zoom } = Resources

type Roots = Extension.Definition["roots"]
const extension = (roots: Roots, target: Extension.Target = Chrome.Target()) =>
  Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1", targets: [target] }, roots),
    import.meta.url,
  )
const failure = (roots: Roots, target?: Extension.Target) =>
  Effect.runPromise(Effect.flip(Extension.plan(extension(roots, target))))

async function output(roots: Roots) {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "new-tab-"))
  const outdir = join(temp.path, "dist")
  await Effect.runPromise(build(extension(roots), { outdir }))
  const files = new Map<string, string>()
  for (const name of readdirSync(outdir).filter((name) => !name.startsWith("."))) {
    if (/\.(json|html|css|js)$/.test(name))
      files.set(name, await Bun.file(join(outdir, name)).text())
  }
  return files
}

const manifest = (files: Map<string, string>) => JSON.parse(files.get("manifest.json") ?? "null")

test("a new tab alone adds no action, worker or popup", async () => {
  const files = await output(Bare)
  expect(manifest(files)).toEqual({
    manifest_version: 3,
    minimum_chrome_version: "106",
    chrome_url_overrides: { newtab: "newtab.html" },
    name: "Demo",
    version: "1",
    permissions: [],
  })
  expect([...files.keys()].sort()).toEqual(["manifest.json", "newtab.html", "newtab.js"])
  expect(files.get("newtab.html")).toContain('<html lang="en">')
  expect(files.get("newtab.html")).not.toContain("stylesheet")
  expect(files.get("newtab.html")).not.toContain('name="description"')
})

test("a new tab and a popup emit separate pages with escaped attributes", async () => {
  const files = await output(Effect.all([NewTab, Panel, Background]))
  expect(manifest(files)).toMatchObject({
    chrome_url_overrides: { newtab: "newtab.html" },
    action: { default_popup: "popup.html", default_title: "Panel" },
  })
  const html = files.get("newtab.html")
  expect(html).toContain('<html lang="fr-CA" class="dark &quot;wide&quot;">')
  expect(html).toContain('<meta name="description" content="A &quot;quoted&quot; &lt;page&gt;">')
  expect(html).toContain("<title>My &quot;tab&quot; &lt;1&gt; &amp; more</title>")
  expect(html).toContain('<link rel="stylesheet" href="newtab.css">')
  expect(html).toContain('<script type="module" src="newtab.js"></script>')
  expect(files.get("newtab.css")).toContain("#root")
  expect(files.get("popup.html")).not.toContain("newtab")
  expect(files.has("popup.css")).toBe(false)
  expect(files.get("newtab.js")).toContain("Could not open this")
})

test("storage is charged to the pages, scripts and workers that use it", async () => {
  const graph = await Effect.runPromise(
    plan(extension(Effect.all([NewTab, Panel, Recorder, Background]))),
  )
  expect(graph.manifest.permissions).toEqual(["clipboardWrite", "storage"])
  const users = new Set(graph.permissions.storage?.map((reason) => reason.split(" → ")[0]))
  expect([...users].sort()).toEqual([
    "Background/Visit",
    "NewTab/Clear",
    "NewTab/FollowTheme",
    "NewTab/FollowVisits",
    "NewTab/FollowZoom",
    "NewTab/Load",
    "NewTab/Save",
    "Panel/Read",
    "Recorder/start",
  ])
  expect(graph.resources.map(({ id }) => id)).not.toContain(`Demo/${Unused.id}`)
  // Declaring storage without a route that uses it grants nothing.
  const unused = await Effect.runPromise(
    plan(extension(Effect.all([Bare, Unused, Zoom, Settings, Visits]))),
  )
  expect(unused.manifest.permissions).toEqual([])
})

test("only one Chrome page can replace the new tab", async () => {
  const missing = Chrome.NewTab("Missing", { title: "Missing", entry: "./missing.ts" })
  for (const target of [Firefox.Target({ id: "demo@example.test" }), Safari.Target()]) {
    const error = await failure(missing, target)
    expect(error.details).toMatchObject({
      code: "LAPEL_TARGET_UNSUPPORTED",
      resource: "Missing",
      target: target.name,
      capability: "Chrome.NewTab",
    })
  }
  const error = await failure(Effect.all([Bare, missing]))
  expect(error.details).toMatchObject({
    code: "LAPEL_NEW_TAB_CONTRACT",
    resource: "Missing",
    related: ["Bare"],
  })
})

test("invalid new tab props and foreign entries fail planning", async () => {
  const valid = { title: "New", entry: "./missing.ts" }
  for (const props of [
    { ...valid, title: " " },
    { ...valid, entry: "" },
    { ...valid, description: " " },
    { ...valid, html: { lang: "" } },
    { ...valid, html: { lang: 'en"><script' } },
    { ...valid, html: { class: " " } },
  ]) {
    expect((await failure(Chrome.NewTab("New", props))).details).toMatchObject({
      code: "LAPEL_NEW_TAB_CONTRACT",
      resource: "New",
    })
  }
  for (const entry of ["./new-tab-bare.ts", "./new-tab-popup.ts"]) {
    const other = Chrome.NewTab("Bare", { title: "Other", entry })
    expect((await failure(other)).details).toMatchObject({
      code: "LAPEL_NEW_TAB_CONTRACT",
      resource: "Bare",
    })
  }
})

const visit = BrowserTest.action(Background.Visit, () => Effect.succeed(7))
const fixtures = () => [
  BrowserTest.storageRecord(Settings, { raw: { theme: "dark", count: "1" } }),
  BrowserTest.storage(Zoom, { initial: 1.5 }),
  BrowserTest.storageCollection(Visits, { raw: { a: "2", bad: 3 } }),
  BrowserTest.clipboard(),
  visit,
]
const scoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect))

test("a new tab runs its commands over fixtures and follows its own writes", () =>
  scoped(
    Effect.gen(function* () {
      const app = yield* BrowserTest.newTab(page, { bindings: fixtures() })
      const other = yield* BrowserTest.newTab(page, { bindings: fixtures() })
      expect(app.play.root.model()).toMatchObject({
        status: "dark|1.5|a=2 bad=Malformed",
        theme: "",
        themes: 0,
      })
      yield* app.play.click("Save")
      expect(app.play.root.model()).toEqual({
        status: "saved",
        theme: "light",
        zoom: "2",
        visits: "__proto__=1",
        themes: 1,
      })
      expect(yield* app.storage.readRecord(Settings)).toMatchObject({
        theme: { _tag: "Present", value: "light" },
        count: { _tag: "Present", value: 1 },
      })
      expect(yield* app.storage.read(Zoom)).toBe(2)
      expect([...(yield* app.storage.readCollection(Visits)).keys()]).toEqual([
        "a",
        "bad",
        "__proto__",
      ])
      // Writing the stored value again changes nothing, so nothing is announced.
      yield* app.play.click("Save")
      expect(app.play.root.model()).toMatchObject({ themes: 1 })
      yield* app.play.click("Clear")
      expect(app.play.root.model()).toEqual({
        status: "cleared",
        theme: "Missing",
        zoom: "Missing",
        visits: "__proto__=Missing",
        themes: 2,
      })
      expect(yield* Effect.flip(app.storage.read(Zoom))).toMatchObject({ reason: "Missing" })
      expect(other.play.root.model()).toMatchObject({ theme: "", zoom: "", visits: "" })
      expect(yield* other.storage.read(Zoom)).toBe(1.5)
    }),
  ))

test("a change from another context reaches the page's subscriptions", () =>
  scoped(
    Effect.gen(function* () {
      const app = yield* BrowserTest.newTab(page, { bindings: fixtures() })
      yield* app.storage.changeRecord(Settings, { theme: "light" })
      yield* app.storage.change(Zoom, { version: 2, value: "3" })
      yield* app.storage.changeCollection(Visits, { c: "4", a: "5" })
      expect(app.play.root.model()).toMatchObject({
        theme: "light",
        zoom: "3",
        visits: "a=5 c=4",
        themes: 1,
      })
      // Only the changed fields arrive, so an unrelated write leaves the theme alone.
      yield* app.storage.changeRecord(Settings, { count: "9" })
      expect(app.play.root.model()).toMatchObject({ themes: 1 })
      yield* app.storage.changeRecord(Settings, { theme: "purple" })
      yield* app.storage.change(Zoom, { version: 1, value: 4 })
      yield* app.storage.changeCollection(Visits, { a: null, c: undefined })
      expect(app.play.root.model()).toMatchObject({
        theme: "Malformed",
        zoom: "4",
        visits: "a=Malformed c=Missing",
      })
      yield* app.storage.changeRecord(Settings, { theme: undefined })
      yield* app.storage.change(Zoom, { version: 3, value: "5" })
      expect(app.play.root.model()).toMatchObject({ theme: "Missing", zoom: "Malformed" })
      yield* app.storage.change(Zoom, undefined)
      expect(app.play.root.model()).toMatchObject({ zoom: "Missing" })
      const error = yield* Effect.flip(app.storage.change(Unused, 1))
      expect(error.message).toContain("Storage/unused")
    }),
  ))

test("simulated storage failures reach the page and announce nothing", () =>
  scoped(
    Effect.gen(function* () {
      for (const failWrites of ["WriteFailed", "Defect"] as const) {
        const app = yield* BrowserTest.newTab(page, {
          bindings: [
            BrowserTest.storageRecord(Settings, { raw: { theme: "dark" }, failWrites }),
            BrowserTest.storage(Zoom, { initial: 1, failWrites }),
            BrowserTest.storageCollection(Visits, { raw: { a: "1" }, failWrites }),
            BrowserTest.clipboard(),
            visit,
          ],
        })
        for (const [button, command] of [
          ["Save", "Save"],
          ["Clear", "Clear"],
        ] as const) {
          yield* app.play.click(button)
          expect(app.play.root.model()).toMatchObject({
            status: failWrites === "Defect" ? `defect in ${command}` : failWrites,
            theme: "",
            zoom: "",
            visits: "",
          })
        }
        expect(yield* app.storage.read(Zoom)).toBe(1)
        expect((yield* app.storage.readCollection(Visits)).size).toBe(1)
      }
      const unreadable = yield* BrowserTest.newTab(page, {
        bindings: [
          BrowserTest.storageRecord(Settings),
          BrowserTest.storage(Zoom),
          BrowserTest.storageCollection(Visits, { failReads: "ReadFailed" }),
          BrowserTest.clipboard(),
          visit,
        ],
      })
      expect(unreadable.play.root.model()).toMatchObject({ status: "ReadFailed" })
    }),
  ))

test("new tab fixtures are checked against the page's plan", () =>
  scoped(
    Effect.gen(function* () {
      const app = yield* BrowserTest.newTab(page, { bindings: fixtures() })
      yield* app.play.click("Share")
      expect(app.play.root.model()).toMatchObject({ status: "shared" })
      expect(yield* app.clipboard.writes).toEqual(["shared"])
      expect(yield* app.openedShortcuts).toBe(1)
      for (const [bindings, message] of [
        [fixtures().slice(1), "Missing new tab fixture: StorageRecord/Settings/read"],
        [[...fixtures(), BrowserTest.storage(Unused)], "Unplanned new tab fixture: Storage/unused"],
        [[...fixtures(), visit], "Duplicate new tab fixture: Background/Visit"],
      ] as const) {
        const error = yield* Effect.flip(BrowserTest.newTab(page, { bindings }))
        expect(error).toMatchObject({ _tag: "FixtureError", message })
      }
    }),
  ))

test("worker fixtures answer the new tab as they answer a popup", () =>
  scoped(
    Effect.gen(function* () {
      const worker = yield* BrowserTest.worker(Background, { Visit: () => Effect.succeed(3) })
      for (const [fixture, count] of [
        [visit, 7],
        [worker, 3],
      ] as const) {
        const app = yield* BrowserTest.newTab(page, {
          bindings: [...fixtures().slice(0, -1), fixture],
        })
        yield* app.play.click("Visit")
        expect(app.play.root.model()).toMatchObject({ status: `visit ${count}` })
      }
      yield* worker.expectCalls(Background.Visit, 1)
    }),
  ))
