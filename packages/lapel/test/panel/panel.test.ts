import { expect, test } from "bun:test"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build, plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import { Cause, Effect, Exit, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Bindings } from "../../src/binding.ts"
import { Panel } from "./resources.ts"

const extension = (roots: Extension.Definition["roots"]) =>
  Extension.at(Extension.make("Demo", { name: "Demo", version: "1" }, roots), import.meta.url)

test("a popup can be the only route to a document action", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "popup-"))
  const outdir = join(temp.path, "dist")
  const graph = await Effect.runPromise(build(extension(Panel), { outdir }))
  expect(graph.popup?.styles).toEqual([new URL("./panel.css", import.meta.url).href])
  expect(graph.popup?.commands).toEqual([{ id: "Panel/Read", bindings: ["Client/Page/Read"] }])
  expect(graph.manifest.background).toBeUndefined()
  expect(graph.manifest.permissions).toEqual(["activeTab", "scripting"])
  expect(graph.scripts[0]?.actions.map(({ id, remote }) => ({ id, remote }))).toEqual([
    { id: "Page/Read", remote: true },
  ])
  expect(graph.bindings).toContainEqual(
    expect.objectContaining({
      from: "Panel/Read",
      to: "Page/Read",
      operation: "document-rpc",
    }),
  )
  const script = await Bun.file(join(outdir, "popup.js")).text()
  expect(script).not.toContain("private page implementation")
  expect(script).not.toContain(import.meta.dir)
  // Effect UI 4.2's devOn and hotOn expose diagnostics, state capture and window hooks.
  const developmentHooks = ["two siblings share the key", "effect/ui/hot", "effect/ui/devtools"]
  expect(developmentHooks.filter((marker) => script.includes(marker))).toEqual([])
  const content = await Bun.file(join(outdir, "content/Page.js")).text()
  expect(content).toContain("private page implementation")
  expect(content).not.toContain("effect/ui/Command")
  expect(await Bun.file(join(outdir, "popup.css")).text()).toContain("#root")
  const devRevision = "a".repeat(64)
  await Effect.runPromise(build(extension(Panel), { outdir, devRevision }))
  const dev = await Bun.file(join(outdir, "popup.js")).text()
  expect(dev).toContain(devRevision)
  expect(dev).toContain("two siblings share the key")
  expect(dev).toContain("effect/ui/hot")
})

test("a popup entry cannot implement a different declaration with the same id", async () => {
  const other = Chrome.Popup("Panel", { title: "Other", entry: "./popup.ts" })
  const error = await Effect.runPromise(Effect.flip(plan(extension(other))))
  expect(error.message).toContain("same popup declaration")
})

test("command services recover thrown defects without swallowing interruption or replaying", async () => {
  const Message = UiSchema.TaggedEnum({ Failed: { command: Schema.String } })
  const calls: string[] = []
  const commands = Panel.commands(
    Message,
    {
      Crash: {
        uses: {},
        run: () => {
          calls.push("crash")
          throw new Error("private failure")
        },
      },
      Cancel: { uses: {}, run: () => Effect.interrupt },
    },
    {
      onDefect: (command) => {
        calls.push(command)
        return Message.Failed({ command })
      },
    },
  )
  const component = Html.component({
    name: "Errors",
    model: Schema.Struct({}),
    message: Message,
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) => h.p("Errors"),
  })
  const implementation = Panel.implement({ commands, component })
  const cancel = await Effect.runPromise(
    Effect.gen(function* () {
      const message = yield* commands.Crash.make().effect
      expect(message).toEqual(Message.Failed({ command: "Crash" }))
      return yield* Effect.exit(commands.Cancel.make().effect)
    }).pipe(
      Effect.provide(implementation.layer),
      Effect.provideService(Bindings, { mode: "live", host: "popup", allowed: new Set<string>() }),
    ),
  )
  expect(Exit.isFailure(cancel) && Cause.hasInterruptsOnly(cancel.cause)).toBe(true)
  expect(calls).toEqual(["crash", "Crash"])
})
