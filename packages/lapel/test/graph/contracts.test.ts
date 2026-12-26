import { expect, test } from "bun:test"
import { Effect } from "effect"
import { resolve } from "../../src/binding.ts"
import * as Chrome from "../../src/chrome/index.ts"
import { Popup } from "../../src/chrome/popup.ts"
import { legacyScript } from "../../src/chrome/script.ts"
import { Action, Binding, Extension } from "../../src/index.ts"
import { declarations, plan } from "../../src/plan.ts"
import { Page as Cyclic } from "./cycle.ts"
import { Page, Panel, Save } from "./table.ts"

const definition = (roots: Extension.Definition["roots"]) =>
  Extension.make("Demo", { name: "Example", version: "1" }, roots)
const inspect = (roots: Extension.Definition["roots"]) =>
  plan(Extension.at(definition(roots), import.meta.url))
const fail = (roots: Extension.Definition["roots"]) =>
  Effect.runPromise(Effect.flip(inspect(roots)))
const cmd = Chrome.Command("save", { description: "Save" }, Page.Save)

test("a popup alone reaches local siblings, sharing a binding independently in both hosts", async () => {
  const graph = await Effect.runPromise(inspect(Panel))
  expect(graph.commands).toEqual([])
  expect(graph.manifest.permissions).toEqual(["activeTab", "scripting", "storage"])
  expect(graph.scripts[0]?.actions.map(({ id, remote }) => [id, remote])).toEqual([
    ["Page/Read", false],
    ["Page/Save", true],
  ])
  expect(graph.bindings).toContainEqual({
    from: "Panel",
    operation: "document-rpc",
    to: "Page/Save",
    host: "popup",
    field: "Panel.uses.call",
  })
  expect(graph.bindings).toContainEqual({
    from: "Binding/Capture",
    operation: "local",
    to: "Page/Read",
    host: "content",
    field: "Save.uses.capture.uses.read",
  })
  expect(
    graph.bindings.filter((edge) => edge.to === "Storage/cache/write").map((edge) => edge.host),
  ).toEqual(["content", "popup"])
  expect(declarations.get(graph)?.get("Binding/Save")).toBe(Save)
  expect(declarations.get(graph)?.get("Page")).toBe(Page)
  expect(await Effect.runPromise(inspect(Effect.all([cmd, Panel])))).toEqual(
    await Effect.runPromise(inspect(Effect.all([Panel, cmd]))),
  )
  expect((await Effect.runPromise(Effect.flip(plan(definition(cmd))))).message).toContain(
    "Extension.at",
  )
})

test("unreached action cycles through a composite still fail without running handlers", async () => {
  const error = await fail(Chrome.Command("go", { description: "Go" }, Cyclic.Other))
  expect(error.details).toMatchObject({
    code: "LAPEL_BINDING_CYCLE",
    related: ["Page/One", "Page/Two", "Page/One"],
  })
})

test("foreign implementation tables are rejected even for identical ids", async () => {
  const impostor = Chrome.ContentScript("Page", {
    entry: "./table.ts",
    injection: "on-demand",
    world: "isolated",
    actions: { Save: Action.make({}) },
  })
  const error = await fail(Chrome.Command("save", { description: "Save" }, impostor.Save))
  expect(error.details?.code).toBe("LAPEL_ACTION_CONTRACT")
})

test("binding identity, host and path are checked even in untyped setups", async () => {
  const extra = Binding.make("Save", { uses: {}, run: () => Effect.void })
  const duplicate = Popup(
    "Panel",
    { entry: import.meta.url, title: "Test" },
    Effect.gen(function* () {
      yield* resolve({ a: Save, b: extra }, "popup")
      return () => Effect.void
    }),
  )
  expect((await fail(duplicate)).details?.code).toBe("LAPEL_BINDING_IDENTITY")
  const nested = Binding.make("Forward", {
    uses: { close: Chrome.closePopup },
    run: ({ close }) => close(),
  })
  const bridge = Binding.make("Bridge", { uses: { nested }, run: ({ nested }) => nested() })
  const Other = legacyScript("Other", {
    entry: import.meta.url,
    injection: "on-demand",
    world: "isolated",
  })
  const invalid = Other.action(
    "Invalid",
    {},
    Effect.gen(function* () {
      // @ts-expect-error Simulate untyped code trying to acquire a popup-only binding.
      yield* resolve({ bridge }, "content")
      return () => Effect.void
    }),
  )
  expect((await fail(invalid)).details).toMatchObject({
    code: "LAPEL_BINDING_HOST",
    field: "Invalid.uses.bridge.uses.nested.uses.close",
    binding: "Popup/close",
    actual: "content",
  })
  const foreign = Other.action(
    "Foreign",
    {},
    Effect.gen(function* () {
      yield* resolve({ read: Page.Read }, "content")
      return () => Effect.void
    }),
  )
  expect((await fail(foreign)).message).toContain("across scripts")
})
