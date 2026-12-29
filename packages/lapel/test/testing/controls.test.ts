import { expect, test } from "bun:test"
import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { BrowserTest as Test } from "@lapeljs/core/testing"
import { Effect, Schema } from "effect"
import { effectResult } from "../../src/cli/failure-effect.ts"
import { BrowserStep } from "../../src/testing/protocol.ts"
import { type BrowserScenario, runScenario } from "../../src/testing/session.ts"

const origin = "https://fixture.test"
const installation: Test.Installation = { network: "offline", origins: [origin] }
const fixture = { url: origin, html: "<main></main>" }
const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./popup.ts" })
const Worker = Chrome.Worker("Counter", {
  entry: "./worker.ts",
  actions: { Read: Action.make({ from: [Panel], success: Schema.Int }) },
})
const Status = Panel.query("Status", Worker.Read)
const C = Panel.commands(
  Schema.String,
  {
    Toggle: { uses: {}, run: () => Effect.succeed("Done") },
  },
  { onDefect: () => "Failed" },
)
const uses = { page: Test.Page, popup: Test.Popup, storage: Test.Storage }

async function record(item: BrowserScenario) {
  const steps: BrowserStep[] = []
  await Effect.runPromise(
    runScenario(item, (step) =>
      Effect.sync(() => {
        steps.push(step)
      }),
    ),
  )
  return steps
}

test("control requests carry data only, including command and query keys", async () => {
  const item = Test.scenario("Controls", {
    target: Panel,
    installation,
    uses,
    covers: [C.Toggle, Status],
    run: ({ page, popup, storage }) =>
      Effect.gen(function* () {
        const doc: Test.Document = yield* page.open(fixture)
        const launcher = doc.overlay("sample-host").byRole("button", "Open", { contains: true })
        yield* launcher.expectVisible()
        yield* launcher.drag({ fromX: 1, fromY: 2, toX: 12, toY: 8 })
        yield* popup.open(Panel)
        const action = popup.button("Pause")
        yield* action.click({ command: C.Toggle })
        yield* popup.button("Refresh").press("Enter", { command: Status })
        yield* popup.switch("Enable").expectChecked(false)
        yield* popup.preview({ width: 196, height: 280, zoom: 2 })
        yield* popup.locator("input").fill("")
        yield* action.expectScreenshot("narrow", { maxDiffPixels: 2, threshold: 0.01 })
        yield* popup.endPreview()
        yield* popup.expectSize({ width: 392, height: 560 })
        yield* popup.close()
        yield* storage.expectAll({})
        yield* storage.expectAbsent("draft")
      }),
  })
  expect(item.covers).toEqual(["Panel/Status", "Panel/Toggle"])
  const requests = await record(item)
  const locator = { role: "button", name: "Open", contains: true }
  const button = { role: "button", name: "Pause" }
  expect(requests).toEqual([
    { op: "page.open", ...fixture },
    { op: "page.control", host: "sample-host", control: { kind: "expectVisible", locator } },
    {
      op: "page.control",
      host: "sample-host",
      control: { kind: "drag", locator, fromX: 1, fromY: 2, toX: 12, toY: 8 },
    },
    { op: "popup.open", popup: "Panel" },
    { op: "popup.control", control: { kind: "click", locator: button, command: "Panel/Toggle" } },
    {
      op: "popup.control",
      control: {
        kind: "press",
        locator: { role: "button", name: "Refresh" },
        key: "Enter",
        command: "Panel/Status",
      },
    },
    {
      op: "popup.control",
      control: { kind: "expectChecked", locator: { role: "switch", name: "Enable" }, value: false },
    },
    { op: "popup.control", control: { kind: "preview", width: 196, height: 280, zoom: 2 } },
    { op: "popup.control", control: { kind: "fill", locator: { selector: "input" }, text: "" } },
    {
      op: "popup.control",
      control: {
        kind: "expectScreenshot",
        locator: button,
        name: "narrow",
        maxDiffPixels: 2,
        threshold: 0.01,
      },
    },
    { op: "popup.control", control: { kind: "endPreview" } },
    { op: "popup.control", control: { kind: "expectSize", width: 392, height: 560 } },
    { op: "popup.close" },
    { op: "storage.expectAll", values: {} },
    { op: "storage.expectAbsent", key: "draft" },
  ])
})

test("a command missing from covers fails before dispatch without printing the control", async () => {
  const item = Test.scenario("MissingCover", {
    target: Panel,
    installation,
    uses,
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        yield* page.open(fixture)
        yield* popup.open(Panel)
        yield* popup.button("Sensitive").click({ command: C.Toggle })
      }),
  })
  const sent: string[] = []
  const exit = await Effect.runPromiseExit(
    runScenario(item, (step) =>
      Effect.sync(() => {
        sent.push(step.op)
      }),
    ),
  )
  expect(sent).toEqual(["page.open", "popup.open"])
  const failure = effectResult(exit, import.meta.url)
  expect(failure).toMatchObject({ category: "missing-coverage", line: expect.any(Number) })
  expect(JSON.stringify(failure)).not.toContain("Sensitive")
})

test("installed controls enforce document scope, ownership and separate layout previews", async () => {
  const other = Chrome.Popup("Other", { title: "Other", entry: "./other.ts" })
  const foreign = other.commands(
    Schema.String,
    { Toggle: { uses: {}, run: () => Effect.succeed("ok") } },
    { onDefect: () => "failed" },
  )
  const item = Test.scenario("Lifetime", {
    target: Panel,
    installation,
    uses,
    covers: [C.Toggle, foreign.Toggle],
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        const invalid = (effect: Effect.Effect<unknown, Test.ScenarioError>) =>
          Effect.map(Effect.flip(effect), (error) => expect(error.reason).toBe("InvalidStep"))
        yield* invalid(popup.button("Pause").click())
        const doc = yield* page.open(fixture)
        yield* invalid(doc.button("Pause").click({ command: C.Toggle }))
        const old = doc.overlay("demo-host").button("Open")
        const current = yield* doc.history({ kind: "pushState", url: `${origin}/next` })
        expect((yield* Effect.flip(old.click())).reason).toBe("StaleDocument")
        yield* popup.open(Panel)
        yield* invalid(current.button("Open").click())
        yield* invalid(popup.button("Pause").click({ command: foreign.Toggle }))
        yield* invalid(popup.button("Refresh").click({ command: Status }))
        // @ts-expect-error a raw id cannot be substituted for the declaration
        yield* invalid(popup.button("Pause").click({ command: "Panel/Toggle" }))
        yield* invalid(popup.endPreview())
        const preview = { width: 300, height: 400 }
        yield* popup.preview(preview)
        yield* invalid(popup.preview(preview))
        yield* invalid(popup.close())
        yield* invalid(popup.click("button"))
        yield* invalid(popup.button("Pause").click({ command: C.Toggle }))
        yield* popup.endPreview()
        yield* popup.close()
        yield* invalid(popup.screenshot("closed"))
        yield* current.button("Open").expectVisible()
      }),
  })
  expect((await record(item)).map((step) => step.op)).toEqual([
    "page.open",
    "page.history",
    "popup.open",
    "popup.control",
    "popup.control",
    "popup.close",
    "page.control",
  ])
})

test("invalid requests are rejected at the strict IPC boundary", () => {
  const decode = Schema.decodeUnknownOption(BrowserStep, { onExcessProperty: "error" })
  const locator = { role: "button", name: "Pause" }
  const screenshot = { kind: "expectScreenshot", name: "pause" }
  for (const control of [
    { kind: "click", locator: { ...locator, selector: "button" } },
    { kind: "click", locator: { role: " ", name: "Pause" } },
    { kind: "click", locator, command: "../../unsafe" },
    { kind: "click", locator, action: "extra" },
    { kind: "press", locator, key: "Ctrl+L" },
    { kind: "press", key: "Enter", command: "Panel/Toggle" },
    { kind: "press", locator, key: "Tab", command: "Panel/Toggle" },
    { kind: "expectMinTarget", locator, width: 0, height: 28 },
    { kind: "expectChecked", locator, value: "false" },
    { kind: "expectText", locator, text: " " },
    { kind: "preview", width: 3000, height: 100, zoom: 2 },
    { kind: "expectBox", locator, width: 5 },
    { ...screenshot, name: "../../image" },
    { ...screenshot, threshold: 1.1 },
    { ...screenshot, maxDiffPixels: -1 },
    { ...screenshot, baseline: "unsafe" },
  ])
    expect(decode({ op: "popup.control", control })._tag).toBe("None")
  for (const control of [
    { kind: "preview", width: 300, height: 400 },
    { kind: "expectBox", locator },
    { kind: "expectBox", locator, saveSize: "new", sameSizeAs: "old" },
    { kind: "click", locator, command: "Overlay/Pin" },
  ])
    expect(decode({ op: "page.control", control })._tag).toBe("None")
})

test("a legacy browser scenario cannot dispatch an installed control or fixture", async () => {
  const item = Test.scenario("Legacy", {
    target: Panel,
    uses,
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        const doc = yield* page.open({ html: "<main></main>" })
        for (const installed of [
          doc.button("Pause").click(),
          doc.overlay("ribbon-panel").button("Pause").click(),
          doc.expectActive(),
          doc.viewport({ width: 400, height: 300 }),
          doc.time(0),
        ])
          expect(yield* Effect.flip(installed)).toMatchObject({
            reason: "InvalidStep",
            detail: "This operation requires an installed scenario.",
          })
        // A key on the page is ordinary input.
        yield* doc.press("Tab")
        yield* popup.open(Panel)
        expect((yield* Effect.flip(popup.button("Pause").click())).reason).toBe("InvalidStep")
      }),
  })
  expect((await record(item)).map((step) => step.op)).toEqual([
    "page.open",
    "page.press",
    "popup.open",
  ])
  expect(() =>
    Test.scenario("Invalid", {
      target: Panel,
      uses: { network: Test.Network },
      run: () => Effect.void,
    }),
  ).toThrow("Invalid browser scenario")
})

test("overlay commands require a witnessed script in the current document", async () => {
  const Overlay = Chrome.Overlay("Ribbon", {
    entry: "./ribbon.ts",
    injection: "automatic",
    world: "isolated",
    runAt: "document_start",
    matches: [`${origin}/*`],
  })
  const commands = Overlay.commands(
    Schema.String,
    {
      Toggle: { uses: {}, run: () => Effect.succeed("ok") },
    },
    { onDefect: () => "failed" },
  )
  const click = (doc: Test.Document) =>
    doc.overlay("ribbon-panel").button("Toggle").click({ command: commands.Toggle })
  const item = Test.scenario("Scope", {
    target: Overlay,
    installation,
    uses,
    covers: [commands.Toggle],
    run: ({ page }) =>
      Effect.gen(function* () {
        const doc = yield* page.open(fixture)
        expect((yield* Effect.flip(click(doc))).reason).toBe("InvalidStep")
        yield* doc.expectScript(Overlay)
        yield* click(doc)
        const updated = yield* doc.history({ kind: "pushState", url: `${origin}/next` })
        yield* click(updated)
        const next = yield* page.navigate(fixture)
        expect((yield* Effect.flip(click(next))).reason).toBe("InvalidStep")
      }),
  })
  expect((await record(item)).map((step) => step.op)).toEqual([
    "page.open",
    "page.expectScript",
    "page.control",
    "page.history",
    "page.control",
    "page.navigate",
  ])
})

test("fixture service and document requests cannot escape their declared origins", async () => {
  const outside = "https://outside.test"
  const item = Test.scenario("Origins", {
    target: Panel,
    installation,
    uses: { page: Test.Page, network: Test.Network },
    run: ({ page, network }) =>
      Effect.gen(function* () {
        const route = { url: `${origin}/api`, method: "GET", json: null } as const
        expect((yield* Effect.flip(network.service({ ...route, url: outside }))).reason).toBe(
          "InvalidStep",
        )
        yield* network.service(route)
        expect(
          (yield* Effect.flip(page.open({ ...fixture, decoy: { ...fixture, url: outside } })))
            .reason,
        ).toBe("InvalidStep")
        const doc = yield* page.open(fixture)
        expect((yield* Effect.flip(doc.fetch(outside))).reason).toBe("InvalidStep")
        expect((yield* Effect.flip(doc.history({ kind: "pushState", url: outside }))).reason).toBe(
          "InvalidStep",
        )
        yield* doc.expectActive()
      }),
  })
  expect((await record(item)).map((step) => step.op)).toEqual([
    "fixture.service",
    "page.open",
    "page.expectActive",
  ])
})

test("an unfinished layout preview cannot pass a toolbar scenario", async () => {
  const item = Test.scenario("Preview", {
    target: Panel,
    installation,
    uses,
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        yield* page.open(fixture)
        yield* popup.open(Panel)
        yield* popup.preview({ width: 320, height: 410 })
      }),
  })
  expect(await Effect.runPromise(Effect.flip(runScenario(item, () => Effect.void)))).toMatchObject({
    reason: "InvalidStep",
    operation: "popup.control",
  })
})
