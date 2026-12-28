import { expect, test } from "bun:test"
import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { BrowserTest, Fixture } from "@lapeljs/core/testing"
import { Effect, Schema } from "effect"
import { installationResources, validInstallation } from "../../src/cli/installed-proof.ts"
import { cdp, expected, fixture, playwright } from "../../src/cli/observations.ts"
import type { TestRef } from "../../src/cli/protocol.ts"
import { faultSteps } from "../../src/testing/fault-protocol.ts"
import { BrowserStep } from "../../src/testing/protocol.ts"
import { runScenario } from "../../src/testing/session.ts"

const origin = "https://fixture.test"
const Panel = Chrome.Popup("Panel", { entry: "./popup.ts", title: "Panel" })
const Notes = Chrome.Worker("Notes", {
  entry: "./worker.ts",
  actions: { Save: Action.make({ from: [Panel] }) },
})
const Draft = Chrome.Storage("draft", { schema: Schema.String, version: 2 })
const Settings = Chrome.Storage.record("Settings", {
  area: "local",
  fields: { name: Schema.NullOr(Schema.String), anything: Schema.Json },
})
const uses = {
  page: BrowserTest.Page,
  storage: BrowserTest.Storage,
  extension: BrowserTest.Extension,
  network: Fixture.Network,
  faults: Fixture.Faults,
  clock: Fixture.Clock,
}
type Run = Parameters<typeof BrowserTest.scenario<typeof uses>>[1]["run"]

async function execute(run: Run, reject?: BrowserStep["op"], previous = false) {
  const item = BrowserTest.scenario("Faults", {
    target: Panel,
    uses,
    installation: {
      network: "offline",
      origins: [origin],
      ...(previous && { previous: { sha256: "a".repeat(64) } }),
    },
    run,
  })
  const steps: BrowserStep[] = []
  const exit = await Effect.runPromiseExit(
    runScenario(item, (step) => {
      steps.push(step)
      return step.op === reject ? Effect.fail("private-only") : Effect.void
    }),
  )
  return { steps, ops: steps.map(({ op }) => op), exit, error: JSON.stringify(exit) }
}

test("faults name one write or action and require an observed injection", async () => {
  const { steps, exit } = await execute(({ faults }) =>
    Effect.gen(function* () {
      const refusal = yield* faults.refuseNextWrite(Draft)
      const raw = yield* faults.refuseNextWrite("raw")
      const outage = yield* faults.storageUnavailable()
      const lost = yield* faults.dropNextReply(Notes.Save)
      const late = yield* faults.holdNextReply(Notes.Save)
      for (const fault of [refusal, raw, outage, lost, late]) yield* fault.expectInjected()
      yield* late.recover()
      expect((yield* Effect.flip(late.recover())).reason).toBe("InvalidStep")
    }),
  )
  expect(exit._tag).toBe("Success")
  expect(steps).toEqual([
    { op: "fault.refuseWrite", token: 1, key: "draft" },
    { op: "fault.refuseWrite", token: 2, key: "raw" },
    { op: "fault.storageUnavailable", token: 3 },
    { op: "fault.dropReply", token: 4, action: "Notes/Save" },
    { op: "fault.holdReply", token: 5, action: "Notes/Save" },
    ...[1, 2, 3, 4, 5].map((token) => ({ op: "fault.expectInjected", token }) as const),
    { op: "fault.recover", token: 5 },
  ])
})

test("a completed case with an unconfirmed fault fails", async () => {
  const { error } = await execute(({ faults }) => faults.refuseNextWrite(Draft))
  expect(error).toContain("fault.expectInjected")
})

test("scopes restore storage, time and the connection in reverse order", async () => {
  const { ops, exit } = await execute(({ faults, clock, network }) =>
    Effect.gen(function* () {
      const failed = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const outage = yield* faults.storageUnavailable()
            yield* outage.expectInjected()
            yield* clock.pause()
            yield* network.disconnect()
            return yield* Effect.fail("application")
          }),
        ),
      )
      expect(failed._tag).toBe("Failure")
      // Explicit recovery leaves the scope nothing to do.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* clock.pause()
          yield* clock.advance("2 minutes")
          yield* clock.resume()
          yield* network.disconnect()
          yield* network.reconnect()
        }),
      )
    }),
  )
  expect(exit._tag).toBe("Success")
  expect(ops).toEqual([
    "fault.storageUnavailable",
    "fault.expectInjected",
    "clock.pause",
    "fixture.disconnect",
    "fixture.reconnect",
    "clock.resume",
    "fault.recover",
    "clock.pause",
    "clock.advance",
    "clock.resume",
    "fixture.disconnect",
    "fixture.reconnect",
  ])
})

test("a failed driver step ends the case without sending recovery to a discarded profile", async () => {
  const { ops, exit, error } = await execute(
    ({ faults }) =>
      Effect.gen(function* () {
        const outage = yield* faults.storageUnavailable()
        yield* outage.expectInjected()
      }),
    "fault.expectInjected",
  )
  expect(exit._tag).toBe("Failure")
  expect(ops).toEqual(["fault.storageUnavailable", "fault.expectInjected"])
  expect(error).not.toContain("private-only")
})

test("clock and connection changes reject impossible transitions before the driver", async () => {
  const { ops, exit } = await execute(({ clock, network }) =>
    Effect.gen(function* () {
      const reject = (effect: Effect.Effect<unknown, { reason: string }>) =>
        Effect.gen(function* () {
          expect((yield* Effect.flip(effect)).reason).toBe("InvalidStep")
        })
      yield* reject(clock.advance(5))
      yield* reject(clock.resume())
      yield* clock.pause()
      yield* reject(Effect.scoped(clock.pause()))
      for (const invalid of [0, -1, 0.5, Number.NaN, Infinity, "2 days"] as const)
        yield* reject(clock.advance(invalid))
      yield* network.reconnect()
      yield* reject(network.reconnect())
      yield* network.disconnect()
      yield* reject(network.expectPending({ method: "GET", url: `${origin}/status` }))
    }),
  )
  expect(exit._tag).toBe("Success")
  expect(ops).toEqual(["clock.pause", "fixture.reconnect", "fixture.disconnect"])
})

test("faults and time stay out of a previous build", async () => {
  const { ops } = await execute(
    ({ extension, faults, clock }) =>
      Effect.gen(function* () {
        yield* extension.installPrevious()
        for (const early of [
          Effect.scoped(clock.pause()),
          Effect.scoped(faults.storageUnavailable()),
        ])
          expect((yield* Effect.flip(early)).reason).toBe("InvalidStep")
        yield* extension.upgrade()
        yield* clock.pause()
        yield* extension.expectSameId()
      }),
    undefined,
    true,
  )
  expect(ops).toEqual([
    "extension.installPrevious",
    "extension.upgrade",
    "clock.pause",
    "extension.expectSameId",
  ])
})

test("corruption picks JSON that the declared schema rejects", async () => {
  const { steps, exit } = await execute(({ storage }) =>
    Effect.gen(function* () {
      yield* storage.corrupt(Draft)
      yield* storage.corrupt(Settings, "name")
      const failure = yield* Effect.flip(storage.corrupt(Settings, "anything"))
      expect(failure.reason).toBe("InvalidStep")
    }),
  )
  expect(exit._tag).toBe("Success")
  expect(steps).toEqual([
    { op: "storage.corrupt", key: "draft", value: null },
    // This field accepts null.
    { op: "storage.corrupt", key: "name", value: [] },
  ])
})

test("faults and the worker clock require an installed case", () => {
  for (const service of [BrowserTest.Faults, BrowserTest.Clock])
    expect(() =>
      BrowserTest.scenario("Shared", {
        target: Panel,
        uses: { service },
        run: () => Effect.void,
      }),
    ).toThrow("Invalid browser scenario")
  const decode = Schema.decodeUnknownOption(BrowserStep, { onExcessProperty: "error" })
  for (const invalid of [
    { op: "fault.refuseWrite", token: 1, key: "" },
    { op: "fault.refuseWrite", token: 0, key: "draft" },
    { op: "fault.dropReply", token: 1, action: "Save" },
    { op: "fault.recover" },
    { op: "clock.advance", millis: 86_400_001 },
    { op: "storage.corrupt", key: "draft" },
  ])
    expect(decode(invalid)._tag).toBe("None")
})

const nodes = [
  { id: "Notes", type: "Chrome.Worker", uses: [] },
  { id: "Notes/Save", type: "Chrome.WorkerAction", from: ["Panel"], uses: [] },
  { id: "Panel", type: "Browser.Popup", uses: [] },
]
const ref = {
  id: "Notes",
  name: "Faults",
  file: "lapel.tests.ts",
  layer: "browser",
  uses: ["page", "popup", "fault", "clock", "fixture", "storage"],
  installation: { network: "offline", origins: [origin] },
} satisfies TestRef
const open = { op: "page.open", ...fixture } as const
const panel = { op: "popup.open", ...cdp, resource: "Panel" } as const
const reply = {
  op: "popup.expectAction",
  ...cdp,
  resource: "Notes/Save",
  reply: "success",
} as const
const outage = { op: "fault.storageUnavailable", ...fixture } as const
const injected = { op: "fault.expectInjected", ...cdp } as const
const step = (op: BrowserStep["op"]) => ({ op, ...fixture })

test("a receipt cannot pass with an unobserved fault or an impossible sequence", () => {
  const valid = (steps: Parameters<typeof validInstallation>[0]["steps"]) =>
    validInstallation(
      { name: "Faults", status: "passed", steps },
      ref,
      installationResources(nodes),
    )
  const start = [open, panel]
  expect(valid([...start, reply])).toBe(true)
  expect(valid([...start, outage, injected, step("fault.recover"), reply])).toBe(true)
  expect(valid([...start, step("clock.pause"), step("clock.advance"), reply])).toBe(true)
  for (const steps of [
    [outage, reply],
    [outage, step("fault.recover"), reply],
    [injected, reply],
    [outage, injected, injected, reply],
    [step("fault.recover"), reply],
    [step("clock.advance"), reply],
    [step("clock.pause"), step("clock.pause"), reply],
    [step("fixture.disconnect"), step("fixture.disconnect"), reply],
    [step("fixture.disconnect"), { op: "fixture.expectPending", ...playwright } as const, reply],
  ])
    expect(valid([...start, ...steps])).toBe(false)
})

test("the driver accepts evidence for every fault operation on an installed extension only", () => {
  for (const { fields } of faultSteps) {
    const op = fields.op.literal
    expect(expected("chrome", op, true)).toEqual(op === "fault.expectInjected" ? cdp : fixture)
    expect(expected("chrome", op, false)).toBeUndefined()
    expect(expected("firefox", op, true)).toBeUndefined()
  }
})
