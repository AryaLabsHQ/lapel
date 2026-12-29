import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as Binding from "../../src/binding.ts"
import * as Chrome from "../../src/chrome/index.ts"
import { legacyScript } from "../../src/chrome/script.ts"
import { Extension, Resource } from "../../src/index.ts"
import { plan } from "../../src/plan.ts"
import { Ambiguous, Bad, PrivateAction, Save } from "./actions.ts"

const extension = (roots: Extension.Definition["roots"], version = "1.0") =>
  Extension.make("Graph", { name: "Graph", version }, roots)
const failing = (roots: Extension.Definition["roots"]) =>
  Effect.runPromise(Effect.flip(plan(extension(roots))))

test("shared actions initialize once per graph while retaining each caller", async () => {
  const first = Chrome.Command("save", { description: "Save" }, Save)
  const second = Chrome.Command("save-again", { description: "Save again" }, Save)
  const a = extension(Effect.all([second, first, first]))
  const b = extension(Effect.all([first, second]))
  const [left, right] = await Promise.all(
    [a, b].map((definition) => Effect.runPromise(plan(definition))),
  )
  expect(left).toEqual(right)
  expect(left?.commands).toHaveLength(2)
  expect(left?.resources).toHaveLength(4)
  expect(left?.scripts).toMatchObject([
    { id: "Page", actions: [{ id: "Page/Save", exportName: "Save", bindings: ["test.write"] }] },
  ])
  expect(left?.manifest.permissions).toEqual(["activeTab", "scripting", "storage"])
  expect(left?.permissions.activeTab).toHaveLength(2)
  expect(left?.permissions.storage).toEqual(["Page/Save → use → test.write"])
  expect(left?.manifest.host_permissions).toBeUndefined()
  const unused = await Effect.runPromise(plan(extension(Effect.void)))
  expect(unused.resources).toEqual([])
  expect(unused.manifest.permissions).toEqual([])
})

test("duplicate ids, cycles and asynchronous planning fail with context", async () => {
  const one = Resource.make("A", "same", Effect.void)
  const two = Resource.make("A", "same", Effect.void)
  expect((await failing(Effect.all([one, two]))).message).toContain("Graph/same")
  const loop: Resource.Resource<void> = Resource.make(
    "Cycle",
    "loop",
    Effect.suspend(() => loop),
  )
  expect((await failing(loop)).message).toContain("Graph/loop → Graph/loop")
  expect((await failing(Effect.sleep(1))).message).toContain("synchronously")
  expect((await failing(Bad)).message).toContain("cannot be called while planning")
})

test("each handler has one unambiguous named export", async () => {
  for (const action of [PrivateAction(), Ambiguous]) {
    expect((await failing(action)).message).toContain("exactly one named export")
  }
})

test("rejects invalid MV3 versions and commands before bundling", async () => {
  for (const version of ["0", "1.02", "65536", "1.2.3.4.5", "1.0-beta"]) {
    const error = await Effect.runPromise(Effect.flip(plan(extension(Effect.void, version))))
    expect(error.message).toContain("Invalid Chrome version")
  }
  for (const key of ["Shift+T", "Ctrl+Alt+K", "Alt+X+K", "Command+Y", "Ctrl+Jpg", "Ctrl+Ctrl+T"]) {
    const bad = Chrome.Command("copy", { description: "Copy", shortcut: { default: key } }, Save)
    expect((await failing(bad)).message).toContain("Invalid default shortcut")
  }
  const commands = [..."ABCDE"].map((c) =>
    Chrome.Command(c, { description: c, shortcut: { default: `Alt+${c}` } }, Save),
  )
  expect((await failing(Effect.all(commands))).message).toContain("at most four")
})

test("host restrictions and duplicate capability owners fail before entry loading", async () => {
  const host = legacyScript("Article", {
    entry: import.meta.url,
    injection: "on-demand",
    world: "isolated",
  })
  const popupOnly = Binding.define("Open", { hosts: ["popup"], run: () => Effect.void })
  const forbidden = host.action(
    "Open",
    {},
    Effect.gen(function* () {
      const open = yield* popupOnly
      return () => open()
    }),
  )
  expect((await failing(forbidden)).message).toContain("cannot use Open in content")
  expect(await Effect.runPromise(forbidden.endpoint(["Open"]).handle(null))).toMatchObject({
    _tag: "Defect",
  })

  const read = () =>
    Binding.define("Store/read", {
      owner: Resource.make("Store", "Store", Effect.void),
      run: () => Effect.void,
    })
  const duplicate = host.action(
    "Duplicate",
    {},
    Effect.gen(function* () {
      yield* read()
      yield* read()
      return () => Effect.void
    }),
  )
  expect((await failing(duplicate)).message).toContain("Duplicate resource Graph/Store")
})

test("menu-only extensions charge permissions to each route without requiring commands", async () => {
  const menu = Chrome.ContextMenu("copy", { title: "Copy", contexts: ["selection", "frame"] }, Save)
  const graph = await Effect.runPromise(plan(extension(menu)))
  expect(graph.manifest.commands).toBeUndefined()
  expect(graph.manifest.background?.service_worker).toBe("worker.js")
  expect(graph.manifest.permissions).toEqual(["activeTab", "contextMenus", "scripting", "storage"])
  expect(graph.permissions.contextMenus).toEqual(["copy → invoke → Page/Save"])
  expect(graph.menus).toEqual([
    {
      name: "copy",
      title: "Copy",
      contexts: ["selection", "frame"],
      action: "Page/Save",
      file: "content/Page.js",
    },
  ])
  const invalid = Chrome.ContextMenu("bad", { title: "", contexts: ["frame"] }, Save)
  expect((await failing(invalid)).message).toContain("Invalid context menu")
})

test("a menu may target the top frame and no other", async () => {
  const props = { title: "Copy", contexts: ["frame"] } as const
  const top = Chrome.ContextMenu("copy", { ...props, frame: "top" }, Save)
  const graph = await Effect.runPromise(plan(extension(top)))
  expect(graph.menus[0]?.frame).toBe("top")
  // @ts-expect-error JavaScript callers cannot name another frame.
  const invalid = Chrome.ContextMenu("bad", { ...props, frame: "clicked" }, Save)
  expect((await failing(invalid)).message).toContain("Invalid context menu")
})
