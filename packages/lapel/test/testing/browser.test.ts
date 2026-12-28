import { expect, test } from "bun:test"
import { Action } from "@lapeljs/core"
import { ScenarioError, scenario } from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import { BrowserTest } from "@lapeljs/core/testing"
import { Effect, Schema } from "effect"
import { BrowserStep, matchesStorage } from "../../src/testing/protocol.ts"
import { runScenario } from "../../src/testing/session.ts"

const Article = Chrome.ContentScript("Article", {
  entry: "./article.ts",
  injection: "on-demand",
  world: "isolated",
  actions: { Copy: Action.make({}) },
})
const Shortcut = Chrome.Command("copy", { description: "Copy selection" }, Article.Copy)
const Menu = Chrome.ContextMenu(
  "copy-menu",
  { title: "Copy", contexts: ["selection"] },
  Article.Copy,
)
const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./panel.ts" })
const Count = Chrome.Storage("count", { version: 2, schema: Schema.NumberFromString })
const Clip = Chrome.Storage("clip", {
  version: 3,
  schema: Schema.Struct({ title: Schema.String, count: Schema.Int }),
})

test("registration is lazy and aliases resolve to isolated, scoped clients", async () => {
  const steps: BrowserStep[] = []
  let late: Effect.Effect<void, ScenarioError> = Effect.void
  let runs = 0
  const uses = { keys: BrowserTest.Keyboard, tab: BrowserTest.Page, output: BrowserTest.Clipboard }
  const item = scenario("CopySelection", {
    target: Shortcut,
    source: import.meta.url,
    uses,
    run: ({ keys, tab, output }) => {
      runs++
      return Effect.gen(function* () {
        const doc = yield* tab.open({ html: "<p>Notes</p>" })
        yield* doc.selectText("p")
        yield* keys.press(Shortcut, { keys: "Ctrl+Shift+U" })
        yield* output.expectText("Notes")
        late = doc.click("p")
      })
    },
  })
  expect(runs).toBe(0)
  expect(item).toMatchObject({
    name: "CopySelection",
    layer: "browser",
    id: "copy",
    source: import.meta.url,
    uses: ["clipboard", "keyboard", "page"],
  })
  await Effect.runPromise(
    runScenario(item, (step) =>
      Effect.sync(() => {
        steps.push(step)
      }),
    ),
  )
  expect(runs).toBe(1)
  expect(await Effect.runPromise(Effect.flip(late))).toMatchObject({ reason: "Closed" })
  expect(steps).toEqual([
    { op: "page.open", html: "<p>Notes</p>" },
    { op: "page.selectText", selector: "p" },
    { op: "keyboard.press", command: "copy", keys: "Ctrl+Shift+U" },
    { op: "clipboard.expectText", text: "Notes" },
  ])
})

test("navigation invalidates old document handles before selectors can hit the next page", async () => {
  const item = BrowserTest.scenario("Navigate", {
    target: Menu,
    uses: { page: BrowserTest.Page, menu: BrowserTest.Menu },
    run: ({ page, menu }) =>
      Effect.gen(function* () {
        const doc = yield* page.open({ html: "<iframe srcdoc='<p>First</p>'></iframe>" })
        yield* doc.selectText("p", { frame: "iframe" })
        yield* menu.choose(Menu, { kind: "selection", selector: "p", frame: "iframe" })
        const next = yield* page.navigate({ html: "<p>Next</p>" })
        yield* next.expectAttached("p")
        yield* doc.click("p")
      }),
  })
  const ops: string[] = []
  const error = await Effect.runPromise(
    Effect.flip(
      runScenario(item, (step) =>
        Effect.sync(() => {
          ops.push(step.op)
        }),
      ),
    ),
  )
  expect(error).toMatchObject({ reason: "StaleDocument", operation: "page.click" })
  expect(ops).toEqual([
    "page.open",
    "page.selectText",
    "menu.choose",
    "page.navigate",
    "page.expectAttached",
  ])
})

test("storage expectations compare real versioned encodings and selected raw fields", async () => {
  const item = scenario("Persistence", {
    target: Panel,
    uses: { local: BrowserTest.Storage },
    run: ({ local }) =>
      Effect.gen(function* () {
        yield* local.expect(Count, 42)
        yield* local.expectFields(Clip, { title: "Notes" }, { contains: ["title"] })
      }),
  })
  const seen: string[] = []
  await Effect.runPromise(
    runScenario(item, (step) =>
      Effect.sync(() => {
        seen.push(step.op)
        if (step.op === "storage.expect") {
          expect(matchesStorage(step, { version: 2, value: "42" })).toBe(true)
          expect(matchesStorage(step, { version: 2, value: 42 })).toBe(false)
        }
        if (step.op === "storage.expectFields") {
          const value = { title: "Field Notes", count: 5 }
          expect(matchesStorage(step, { version: 3, value })).toBe(true)
          expect(matchesStorage(step, { version: 2, value })).toBe(false)
          expect(matchesStorage(step, { version: 3, value, extra: true })).toBe(false)
          expect(matchesStorage(step, { version: 3, value: { title: "Wrong" } })).toBe(false)
          expect(matchesStorage(step, undefined)).toBe(false)
        }
      }),
    ),
  )
  expect(seen).toEqual(["storage.expect", "storage.expectFields"])
})

test("empty assertions and malformed driver payloads fail before dispatch", async () => {
  const item = scenario("Malformed", {
    target: Shortcut,
    uses: { clipboard: BrowserTest.Clipboard },
    run: ({ clipboard }) => clipboard.expectText("", { contains: true }),
  })
  const error = await Effect.runPromise(
    Effect.flip(runScenario(item, () => Effect.die("dispatched"))),
  )
  expect(error).toBeInstanceOf(ScenarioError)
  expect(error).toMatchObject({ reason: "InvalidStep", operation: "clipboard.expectText" })
  const valid = Schema.is(BrowserStep)
  const base = { op: "storage.expectFields", key: "clip", version: 3, contains: [] }
  expect(valid({ ...base, fields: {} })).toBe(false)
  expect(valid({ ...base, fields: { title: "" }, contains: ["title"] })).toBe(false)
  expect(valid({ ...base, fields: { title: "OK" }, contains: ["count"] })).toBe(false)
  expect(valid({ op: "keyboard.press", command: "unknown key" })).toBe(false)
  expect(valid({ op: "menu.choose", kind: "page", selector: "p" })).toBe(false)
})

test("driver failures stop execution without repeating the input", async () => {
  const item = scenario("Error", {
    target: Panel,
    uses: { popup: BrowserTest.Popup },
    run: ({ popup }) =>
      Effect.gen(function* () {
        yield* popup.open(Panel)
        yield* popup.click("button")
      }),
  })
  let calls = 0
  const error = await Effect.runPromise(
    Effect.flip(
      runScenario(item, () => {
        calls++
        return Effect.fail("closed")
      }),
    ),
  )
  expect(error).toMatchObject({ reason: "DriverFailed", operation: "popup.open", cause: "closed" })
  expect(calls).toBe(1)
})

// Type-only examples exercise the same registration surface as an extension.
scenario("Types", {
  target: Shortcut,
  uses: { keyboard: BrowserTest.Keyboard, storage: BrowserTest.Storage, menu: BrowserTest.Menu },
  run: (api) => {
    // @ts-expect-error an undeclared service is unavailable
    api.clipboard.expectText("text")
    // @ts-expect-error a menu cannot be pressed as a shortcut
    void api.keyboard.press(Menu)
    // @ts-expect-error a shortcut cannot be selected from a menu
    void api.menu.choose(Shortcut, { kind: "page", selector: "body" })
    // @ts-expect-error the decoded count must be a number
    void api.storage.expect(Count, "42")
    // @ts-expect-error partial values must use the declared fields
    void api.storage.expectFields(Clip, { unknown: "text" })
    // @ts-expect-error substring matching only supports string fields
    void api.storage.expectFields(Clip, { count: 42 }, { contains: ["count"] })
    return Effect.void
  },
})
