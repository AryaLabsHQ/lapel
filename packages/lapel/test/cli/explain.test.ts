import { expect, test } from "bun:test"
import { existsSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { safeFile } from "../../src/cli/explain-source.ts"

const cli = resolve(import.meta.dir, "../../src/cli/lapel.ts")
function fixture(
  dir: string,
  binding = "Chrome.Worker.action(Runtime.Service, s => s.actions.setCapture)",
) {
  const file = (name: string, code: string) => writeFileSync(join(dir, name), code)
  file(
    "extension.ts",
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import { Panel, Capture } from "./resources"
    console.log("PRIVATE")
    export default Extension.make("Notes", { name: "Notes", version: "1" }, Effect.all([Capture, Panel]))
  `,
  )
  file(
    "resources.ts",
    `
    import { Schema } from "effect"
    import { Action } from "@lapeljs/core"
    import * as Chrome from "@lapeljs/core/chrome"
    export const Panel = Chrome.Popup("Panel", { title: "Notes", entry: "./popup.ts" })
    export const Capture = Chrome.Worker("Capture", {
      entry: "./worker.ts", permissions: { webNavigation: "PRIVATE" },
      actions: {
        Write: Action.make({ from: [Panel], payload: Schema.Struct({ enabled: Schema.Boolean }) }),
        Read: Action.make({ from: [Panel], success: Schema.Boolean }),
      },
    })
    export const Settings = Chrome.Storage.record("Settings", {
      area: "local", fields: { enabled: Schema.Boolean },
    })
  `,
  )
  file(
    "commands.ts",
    `
    import { UiSchema } from "effect/ui"
    import { Panel, Capture } from "./resources"
    export const M = UiSchema.TaggedEnum({ Done: {} })
    export const Current = Panel.query("Current", Capture.Read)
    export const Commands = Panel.commands(M, {
      SetCapture: Panel.mutation(Capture.Write, {
        invalidates: [Current], onSuccess: () => M.Done(), onFailure: () => M.Done(),
      }),
    }, { onDefect: () => M.Done(), queries: [Current] })
  `,
  )
  file(
    "popup.ts",
    `
    import { Schema } from "effect"
    import { Html } from "effect/ui/html"
    import { Panel } from "./resources"
    import { M, Commands as C } from "./commands"
    const decoy = "C.SetCapture.make()"
    // C.SetCapture.make()
    const component = Html.component({ name: "Notes", model: Schema.Struct({}), message: M }).make({
      init: ($) => $.set({}).run(C.SetCapture.make({ enabled: false })),
      update: { Done: ($) => $.model },
      view: (h) => h.p(decoy),
    })
    function unrelated(C) { return C.SetCapture.make() }
    export default Panel.implement({ commands: C, component })
  `,
  )
  file(
    "worker.ts",
    `
    import * as Chrome from "@lapeljs/core/chrome"
    import { Capture, Settings } from "./resources"
    import * as Runtime from "./runtime"
    import { read } from "./read"
    export default Capture.implement({
      uses: { write: Settings.write },
      layer: (api) => Runtime.layer(api),
      actions: {
        Write: ${binding},
        Read: { uses: {}, run: read },
      },
    })
  `,
  )
  file(
    "read.ts",
    `
    import { Effect } from "effect"
    export const read = () => Effect.succeed(false)
  `,
  )
  file(
    "runtime.ts",
    `
    import { Context, Effect, Layer } from "effect"
    import * as Handlers from "./handlers"
    export class Service extends Context.Service()("PRIVATE") {}
    const make = Effect.fn("PRIVATE")(function* (api) {
      const actions = yield* Handlers.make(api)
      return { actions }
    })
    export const layer = (api) => Layer.effect(Service, make(api)).pipe(Layer.provide(Layer.empty))
  `,
  )
  file(
    "settings.ts",
    `
    import { Context } from "effect"
    import { Storage } from "@lapeljs/core/browser"
    export class Service extends Context.Service()("PRIVATE") {}
    export const state = (options) => Storage.persistent(options)
  `,
  )
  file(
    "handlers.ts",
    `
    import { Effect } from "effect"
    import { writeFileSync } from "node:fs"
    import * as Settings from "./settings"
    export const make = Effect.fn("PRIVATE")(function* ({ write }) {
      writeFileSync(import.meta.dir + "/ran", "PRIVATE")
      const settings = yield* Settings.Service
      const setCapture = Effect.fn("PRIVATE")(function* (input) { yield* settings.save; yield* write(input) })
      return { setCapture }
    })
  `,
  )
  file(
    "lapel.tests.ts",
    `
    import { Effect } from "effect"
    import { BrowserTest as T, play, worker, story } from "@lapeljs/core/testing"
    import { Panel } from "./resources"
    import { Commands } from "./commands"
    const run = Effect.die("PRIVATE")
    const scenario = (name, covers) => T.scenario(name, {
      source: import.meta.url, target: Panel, installation: {network: "offline", origins:["https://private.test"]},
      uses: { page: T.Page, popup: T.Popup }, run: () => run, ...(covers && { covers }),
    })
    export default [
      play("Panel/SetCapture", import.meta.url, run),
      play("Panel/SetCapture", import.meta.url, run),
      worker("Capture/Write", import.meta.url, run),
      story("Panel/Current", import.meta.url, run),
      scenario("Unrelated"),
      scenario("Save", [Commands.SetCapture]),
    ]
  `,
  )
}

function run(cwd: string, args: string[], status = 0) {
  const child = Bun.spawnSync([process.execPath, cli, "explain", ...args], { cwd })
  const text = child.stdout.toString()
  expect(child.exitCode, text + child.stderr.toString()).toBe(status)
  expect(text).not.toContain(cwd)
  expect(text).not.toContain("PRIVATE")
  expect(text).not.toContain("private.test")
  expect(existsSync(join(cwd, "ran"))).toBeFalse()
  expect(existsSync(join(cwd, ".lapel"))).toBeFalse()
  return text
}

test("explain follows UI, action, service factory, invalidation, storage and distinct test cases", () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".explain-"))
  fixture(dir.path)
  const report = JSON.parse(run(dir.path, ["Panel/SetCapture", "--json"]))
  expect(report).toMatchObject({
    command: "explain",
    schemaVersion: 1,
    ok: true,
    target: "chrome",
    definition: { file: "commands.ts", name: "SetCapture", line: 7 },
    uiHandlers: [{ file: "popup.ts", line: 9 }],
    invalidates: ["Panel/Current"],
    actions: [
      {
        id: "Capture/Write",
        entry: "worker.ts",
        definition: "resources.ts",
        binding: { file: "worker.ts", line: 10 },
        service: { file: "runtime.ts", name: "Service" },
        selector: "actions.setCapture",
        handler: { file: "handlers.ts", name: "setCapture", line: 8 },
        persistenceSites: [{ file: "settings.ts", line: 5, name: "Storage.persistent" }],
      },
      { id: "Capture/Read", handler: { file: "read.ts", name: "read" } },
    ],
    permissions: ["storage"],
    worker: { permissions: ["webNavigation"] },
    persistence: [
      { id: "StorageRecord/Settings/write", definition: "resources.ts", via: ["Capture/start"] },
    ],
    tests: [
      { id: "Panel/SetCapture", layer: "play", case: 1 },
      { id: "Panel/SetCapture", layer: "play", case: 2 },
      { id: "Capture/Write", layer: "worker", case: 1 },
      { id: "Panel/Current", layer: "story", case: 1 },
      { id: "Panel", layer: "browser", name: "Save", case: 2, matches: ["Panel/SetCapture"] },
    ],
    unknowns: [],
  })
  const human = run(dir.path, ["Panel/SetCapture", "extension.ts"])
  expect(human).toContain("handlers.ts:8 (setCapture)")
  expect(human).toContain("Panel/Current")
  expect(human).toContain("play #2")
})

test("an explicit service use resolves the method, a dynamic selector stays unknown", () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".explain-"))
  fixture(
    dir.path,
    "{ uses: {}, run: (_, input) => Runtime.Service.use(({ actions }) => actions.setCapture(input)) }",
  )
  const report = JSON.parse(run(dir.path, ["Capture/Write", "--json"]))
  expect(report.actions[0]).toMatchObject({
    selector: "actions.setCapture",
    handler: { file: "handlers.ts", line: 8 },
  })
  fixture(dir.path, "Chrome.Worker.action(Runtime.Service, s => s.actions[globalThis.key])")
  const dynamic = JSON.parse(run(dir.path, ["Capture/Write", "--json"]))
  expect(dynamic.actions[0].handler).toBeUndefined()
  expect(dynamic.unknowns).toContain("Capture/Write handler implementation")
})

test("unknown IDs and unsafe source paths do not leak into explanations", () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".explain-"))
  fixture(dir.path)
  expect(JSON.parse(run(dir.path, ["PRIVATE", "--json"], 1))).toMatchObject({
    code: "UnknownResource",
    command: "explain",
    phase: "explain",
    ok: false,
  })
  for (const file of [
    "../other.ts",
    "file:///secret.ts",
    "/outside.ts",
    "C:\\secret.ts",
    "name\nnew.ts",
    "node_modules/x.ts",
  ])
    expect(safeFile(file)).toBeUndefined()
})

test("private services and inline page handlers resolve without exported names", () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".explain-"))
  fixture(dir.path)
  writeFileSync(
    join(dir.path, "worker.ts"),
    `
    import * as Chrome from "@lapeljs/core/chrome"
    import { Effect, Layer, Context } from "effect"
    import { Capture } from "./resources"
    class Local extends Context.Service()("PRIVATE") {}
    export default Capture.implement({
      layer: Layer.succeed(Local, {
        save: () => Effect.void,
        read: () => Effect.succeed(false),
      }),
      actions: {
        Write: Chrome.Worker.action(Local, (s) => s.save),
        Read: Chrome.Worker.action(Local, (s) => s.read),
      },
    })
  `,
  )
  const report = JSON.parse(run(dir.path, ["Panel/SetCapture", "--json"]))
  expect(report.actions[0]).toMatchObject({
    service: { file: "worker.ts", name: "Local", line: 5 },
    handler: { file: "worker.ts", name: "save", line: 8 },
  })
  const starter = resolve(import.meta.dir, "../../src/cli/starter")
  const shortcut = JSON.parse(run(starter, ["mark-page", "--json"]))
  expect(shortcut.permissions).toEqual(["activeTab", "scripting"])
  expect(shortcut.actions[0]).toMatchObject({
    id: "Page/Mark",
    definition: "resources.ts",
    handler: { file: "page.ts", name: "Mark" },
  })
})
