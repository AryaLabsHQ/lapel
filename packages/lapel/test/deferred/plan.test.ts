import { expect, test } from "bun:test"
import { Action, Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import extension from "./extension.ts"
import page from "./page.ts"
import { Reader } from "./invalid-reader.ts"
import { Highlighter, Notes, Page, Panel } from "./resources.ts"

type Roots = Extension.Definition["roots"]
const define = (roots: Roots, target: Extension.Target = Chrome.Target()) =>
  Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1", targets: [target] }, roots),
    import.meta.url,
  )
const failure = async (roots: Roots, target?: Extension.Target) =>
  (await Effect.runPromise(Effect.flip(Extension.plan(define(roots, target))))).details

test("a compute worker is planned with its callers and asks for no permission", async () => {
  const graph = await Effect.runPromise(plan(define(Panel)))
  expect(graph.manifest).toEqual({
    manifest_version: 3,
    minimum_chrome_version: "106",
    action: { default_popup: "popup.html", default_title: "Check" },
    name: "Demo",
    version: "1",
    permissions: [],
  })
  expect(graph.compute).toEqual([
    {
      id: "Highlighter",
      entry: new URL("./highlighter.ts", import.meta.url).href,
      file: "compute/Highlighter.js",
      actions: ["fail", "highlight", "interruptions", "wait"].map((name) => `Highlighter/${name}`),
    },
  ])
  expect(graph.bindings.filter(({ operation }) => operation === "compute-rpc")).toEqual([
    {
      from: "Panel/Check",
      operation: "compute-rpc",
      to: "Highlighter/fail",
      host: "popup",
      field: "Check.uses.fail",
    },
    {
      from: "Panel/Check",
      operation: "compute-rpc",
      to: "Highlighter/highlight",
      host: "popup",
      field: "Check.uses.highlight",
    },
  ])
  // A command that hands a client to a lazy module is charged for it like any other.
  const { manifest, permissions } = await Effect.runPromise(plan(define(Page)))
  expect(manifest.permissions).toEqual(["storage"])
  expect(permissions.storage?.map((reason) => reason.split(" → ")[0])).toEqual([
    "Page/Export",
    "Page/Load",
  ])
  const firefox = await Effect.runPromise(
    plan(Extension.at(extension, new URL("./extension.ts", import.meta.url).href), "firefox"),
  )
  expect(firefox.manifest.permissions).toEqual([])
  expect(firefox.compute).toHaveLength(1)
})

test("only extension pages on Chrome and Firefox can call a compute worker", async () => {
  expect(await failure(Panel, Safari.Target())).toMatchObject({
    code: "LAPEL_TARGET_UNSUPPORTED",
    target: "safari",
    capability: "computeWorker",
  })
  expect(await failure(Reader)).toMatchObject({ code: "LAPEL_BINDING_HOST" })
})

test("a compute worker's declaration and entry must agree", async () => {
  const actions = { run: Action.make({}) }
  const worker = (entry: string) => Browser.ComputeWorker("Highlighter", { entry, actions })
  const contract = { code: "LAPEL_COMPUTE_CONTRACT", resource: "Highlighter" }
  expect(await failure(worker("./count.ts"))).toMatchObject(contract)
  // The entry implements another declaration with the same id.
  expect(await failure(worker("./highlighter.ts"))).toMatchObject(contract)
  expect(await failure(worker(" "))).toMatchObject(contract)
  expect(
    await failure(Browser.ComputeWorker("Highlighter", { entry: "./highlighter.ts", actions: {} })),
  ).toMatchObject(contract)
  expect(worker("./x.ts").implement({} as never).issue).toBe("Expected exactly these handlers: run")
  expect(() =>
    Browser.ComputeWorker("Bad", { entry: "./x.ts", actions: { implement: actions.run } }),
  ).toThrow("Invalid compute action: Bad/implement")
})

test("a page fixture answers its compute actions and loads its lazy modules", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const calls: string[] = []
        const { play, storage } = yield* BrowserTest.newTab(page, {
          bindings: [
            BrowserTest.action(Highlighter.highlight, ({ code }) =>
              Effect.sync(() => {
                calls.push(code)
                return [{ from: 0, to: 5, kind: "keyword" as const }]
              }),
            ),
            BrowserTest.action(Highlighter.wait, () => Effect.never),
            BrowserTest.action(Highlighter.interruptions, () => Effect.succeed(3)),
            BrowserTest.action(Highlighter.fail, { transportFailure: "send" }),
            BrowserTest.storageRecord(Notes),
          ],
        })
        const result = () => play.root.model()?.result
        yield* play.click("highlight")
        expect(result()).toBe("keyword")
        expect(calls).toEqual(['const a = "b"'])
        yield* play.click("crash")
        expect(result()).toBe("TransportError")
        yield* play.click("export")
        expect(result()).toBe("exported-by-lazy-module 4 words")
        expect(yield* storage.readRecord(Notes)).toMatchObject({ exported: { value: 13 } })
      }),
    ),
  ))
