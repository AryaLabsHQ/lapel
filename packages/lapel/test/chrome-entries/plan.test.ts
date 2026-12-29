import { expect, test } from "bun:test"
import { Action, Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import { declarations } from "../../src/plan.ts"
import { Save } from "../graph/actions.ts"
import { BroadReader } from "./broad-reader.ts"
import { Invalid } from "./invalid.ts"
import { automatic, Capture, Panel, popup, Reader, worker } from "./resources.ts"

type Roots = Extension.Definition["roots"]
const extension = (roots: Roots, target: Extension.Target = Chrome.Target()) =>
  Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1", targets: [target] }, roots),
    import.meta.url,
  )
const inspect = (roots: Roots) => Effect.runPromise(plan(extension(roots)))
const failure = (roots: Roots) => Effect.runPromise(Effect.flip(plan(extension(roots))))
const entry = (path: string) => new URL(path, import.meta.url).href

test("repeated roots share their declarations and planning never starts the entries", async () => {
  const graph = await inspect(Effect.all([Reader, Capture, Reader, Capture]))
  expect(graph.resources).toEqual([
    { id: "Demo/Capture", type: "Chrome.Worker" },
    { id: "Demo/Reader", type: "Browser.ContentScript" },
  ])
  expect(declarations.get(graph)?.get("Capture")).toBe(Capture)
  expect(declarations.get(graph)?.get("Reader")).toBe(Reader)
  expect(graph.worker).toEqual({ ...worker, id: "Capture", entry: entry("./worker.ts") })
  expect(graph.scripts).toEqual([
    {
      id: "Reader",
      entry: entry("./reader.ts"),
      file: "content/Reader.js",
      automatic: { matches: ["https://example.test/*"], runAt: "document_start" },
      actions: [],
    },
  ])
  const background = await import("./worker.ts")
  const content = await import("./reader.ts")
  expect(Effect.isEffect(background.default.setup)).toBe(true)
  expect(Effect.isEffect(content.default.setup)).toBe(true)
  expect(background.started).toBe(false)
  expect(content.started).toBe(false)
})

test("only reachable resources grant permissions or install scripts", async () => {
  const background = await inspect(Capture)
  expect(background.manifest.background?.service_worker).toBe("worker.js")
  expect(background.manifest.permissions).toEqual(["activeTab", "debugger"])
  expect(background.manifest.host_permissions).toEqual(["https://api.example.test/*"])
  expect(background.manifest.content_scripts).toBeUndefined()

  const content = await inspect(
    Effect.all([Reader, Browser.whenSupported(Browser.Capability.eventPage, Capture)]),
  )
  expect(content.worker).toBeUndefined()
  expect(content.manifest.background).toBeUndefined()
  expect(content.manifest.permissions).toEqual([])
  expect(content.manifest.host_permissions).toBeUndefined()
  expect(content.manifest.content_scripts).toMatchObject([
    { matches: ["https://example.test/*"], js: ["content/Reader.js"], run_at: "document_start" },
  ])
})

test("commands retain their on-demand route and share grants with a custom worker", async () => {
  const save = Chrome.Command("save", { description: "Save" }, Save)
  const graph = await inspect(Effect.all([Capture, save, Reader]))
  expect(graph.commands).toEqual([{ name: "save", action: "Page/Save", file: "content/Page.js" }])
  expect(graph.manifest.content_scripts?.map(({ js }) => js)).toEqual([["content/Reader.js"]])
  expect(graph.manifest.permissions).toEqual(["activeTab", "debugger", "scripting", "storage"])
  expect(graph.permissions.activeTab).toEqual([
    "Capture: Inspect the selected tab",
    "save → invoke → Page/Save",
  ])
  expect(graph.permissions.debugger).toEqual(["Capture: Observe response bodies"])
  expect(await inspect(Effect.all([Reader, save, Capture]))).toEqual(graph)
})

test("scoped popup mounts plan the default export and styles without a DOM", async () => {
  const graph = await inspect(Panel)
  expect(graph.popup).toMatchObject({
    id: "Panel",
    mount: true,
    exportName: "default",
    styles: [entry("../panel/panel.css")],
    bindings: [],
  })
  expect(graph.manifest.action).toEqual({ default_popup: "popup.html", default_title: "Pages" })
  expect(graph.manifest.permissions).toEqual([])
  expect(graph.manifest.background).toBeUndefined()
})

test("a graph admits one worker and rejects duplicate declarations before loading entries", async () => {
  const other = Chrome.Worker("Other", { entry: "./missing.ts" })
  expect((await failure(Effect.all([Capture, other]))).details).toMatchObject({
    code: "LAPEL_WORKER_CONTRACT",
    resource: "Other",
    field: "worker",
  })
  const duplicate = Chrome.ContentScript("Reader", automatic)
  expect((await failure(Effect.all([Reader, duplicate]))).message).toContain(
    "Duplicate resource Demo/Reader",
  )
})

test("Chrome-only resources fail explicitly on Firefox and Safari before imports", async () => {
  const background = Chrome.Worker("Capture", { entry: "./missing.ts" })
  const content = Chrome.ContentScript("Reader", { ...automatic, entry: "./missing.ts" })
  for (const target of [Firefox.Target({ id: "demo@example.test" }), Safari.Target()]) {
    for (const resource of [background, content]) {
      const error = await Effect.runPromise(
        Effect.flip(Extension.plan(extension(resource, target))),
      )
      expect(error.details).toMatchObject({
        code: "LAPEL_TARGET_UNSUPPORTED",
        target: target.name,
        resource: resource.id,
      })
    }
  }
})

test("a matching name cannot substitute for the declaration that owns an entry", async () => {
  for (const [resource, code, source] of [
    [Chrome.Worker("Capture", worker), "LAPEL_WORKER_CONTRACT", "./worker.ts"],
    [Chrome.ContentScript("Reader", automatic), "LAPEL_CONTENT_CONTRACT", "./reader.ts"],
    [Browser.Popup("Panel", popup), "LAPEL_POPUP_CONTRACT", "./popup.ts"],
  ] as const) {
    expect((await failure(resource)).details).toMatchObject({
      code,
      resource: resource.id,
      source: entry(source),
    })
  }
})

test("entry modules must default-export an implementation with Effect setup", async () => {
  const background = Chrome.Worker("Capture", { entry: "./resources.ts" })
  const content = Chrome.ContentScript("Reader", { ...automatic, entry: "./resources.ts" })
  expect((await failure(background)).details?.code).toBe("LAPEL_WORKER_CONTRACT")
  expect((await failure(content)).details?.code).toBe("LAPEL_CONTENT_CONTRACT")
  expect((await failure(Invalid)).details).toMatchObject({
    code: "LAPEL_WORKER_CONTRACT",
    resource: "Invalid",
    source: entry("./invalid.ts"),
  })
})

test("invalid grants identify the field and offending key before loading the worker", async () => {
  const entry = "./missing.ts"
  for (const [resource, field, key] of [
    [Chrome.Worker("BadApi", { entry, permissions: { storage: "  " } }), "permissions", "storage"],
    [
      Chrome.Worker("BadHost", { entry, hosts: { "https://example.test/*": "" } }),
      "hosts",
      "https://example.test/*",
    ],
    [
      // @ts-expect-error Unsupported grants must also fail for JavaScript callers.
      Chrome.Worker("Unknown", { entry, permissions: { unknown: "Read" } }),
      "permissions",
      "unknown",
    ],
  ] as const) {
    const error = await failure(resource)
    expect(error.details).toMatchObject({ code: "LAPEL_WORKER_CONTRACT", field })
    expect(error.message).toContain(key)
  }
  // @ts-expect-error A list cannot grant permissions without reasons.
  const list = Chrome.Worker("List", { entry, permissions: ["storage"] })
  expect((await failure(list)).details).toMatchObject({
    code: "LAPEL_WORKER_CONTRACT",
    field: "permissions",
  })
})

test("automatic scripts reject invalid times, unknown worlds and on-demand actions", async () => {
  const props = { ...automatic, entry: "./missing.ts" }
  for (const resource of [
    // @ts-expect-error JavaScript can supply a non-MV3 injection time.
    Chrome.ContentScript("BadTime", { ...props, runAt: "interactive" }),
    // @ts-expect-error Manifest V3 has no other world for a declared script.
    Chrome.ContentScript("Other", { ...props, world: "USER_SCRIPT" }),
    // @ts-expect-error The page's own world has no extension messaging.
    Chrome.ContentScript("Main", { ...props, world: "main", actions: { Read: Action.make() } }),
    // @ts-expect-error An automatic script cannot also declare on-demand actions.
    Chrome.ContentScript("Mixed", { ...props, actions: {} }),
  ]) {
    expect((await failure(resource)).details).toMatchObject({
      code: "LAPEL_CONTENT_CONTRACT",
      resource: resource.id,
    })
  }
})

test("broad patterns are planned only with their reason", async () => {
  const props = { ...automatic, entry: "./missing.ts" }
  for (const resource of [
    Chrome.ContentScript("NoReason", { ...props, matches: ["<all_urls>"] }),
    Chrome.ContentScript("BlankReason", { ...props, matches: ["file:///*"], broadAccess: " " }),
    Chrome.ContentScript("NoBroad", { ...props, broadAccess: "Reads any page" }),
  ]) {
    expect((await failure(resource)).details).toMatchObject({
      code: "LAPEL_CONTENT_CONTRACT",
      resource: resource.id,
    })
  }
  const graph = await inspect(BroadReader)
  expect(graph.scripts[0]?.automatic).toEqual({
    matches: ["*://*/*", "file:///*"],
    broadAccess: "Opens pages saved on this computer",
    runAt: "document_start",
  })
  expect(graph.manifest.content_scripts?.[0]?.matches).toEqual(["*://*/*", "file:///*"])
  expect(graph.manifest.host_permissions).toBeUndefined()
  expect(graph.manifest.permissions).toEqual([])
})
