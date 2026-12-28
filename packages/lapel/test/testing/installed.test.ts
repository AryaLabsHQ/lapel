import { expect, test } from "bun:test"
import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { BrowserTest as Test } from "@lapeljs/core/testing"
import { Effect, Schema } from "effect"
import { BrowserStep, Covers, Installation, isFixturePage } from "../../src/testing/protocol.ts"
import { type BrowserScenario, runScenario } from "../../src/testing/session.ts"

const origin = "https://fixture.test"
const installation: Installation = { network: "offline", origins: [origin] }
const upgrade = { ...installation, previous: { sha256: "a".repeat(64) } }
const fixture = { url: `${origin}/article`, html: "<article>Read</article>" }
const response = { url: `${origin}/items`, json: [{ id: 1 }] }
const automatic = {
  entry: "./reader.ts",
  injection: "automatic",
  matches: [`${origin}/*`],
  world: "isolated",
  runAt: "document_start",
} as const
const Reader = Chrome.ContentScript("Reader", { ...automatic, actions: { Read: Action.make({}) } })
const Overlay = Chrome.Overlay("Overlay", automatic)
const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./panel.ts" })
class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {
  reason: Schema.String,
}) {}
const Worker = Chrome.Worker("Worker", {
  entry: "./worker.ts",
  actions: {
    Add: Action.make({
      from: [Reader],
      payload: Schema.NumberFromString,
      success: Schema.Struct({ count: Schema.NumberFromString }),
      error: Schema.Struct({ limit: Schema.NumberFromString }),
    }),
    Connect: Action.make({ from: [Panel], error: Unavailable }),
    Broken: Action.make({
      from: [Panel],
      error: Schema.String.check(
        Schema.makeFilter((value) => {
          throw new Error(value)
        }),
      ),
    }),
    Reset: Action.make({ from: [Panel] }),
  },
})
const uses = {
  page: Test.Page,
  popup: Test.Popup,
  extension: Test.Extension,
  storage: Test.Storage,
}

function record(item: BrowserScenario, steps: BrowserStep[]) {
  return runScenario(item, (step) =>
    Effect.sync(() => {
      steps.push(step)
    }),
  )
}

test("installed registrations normalize references and encode exact action expectations", async () => {
  const item = Test.scenario("Read", {
    target: Reader,
    installation,
    uses,
    covers: [Worker.Reset, Panel, Worker, Overlay, Worker.Add],
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        const doc = yield* page.open({ ...fixture, responses: [response] })
        yield* doc.expectScript(Overlay)
        yield* doc.expectAction(Reader, Worker.Add, { payload: 41, success: { count: 42 } })
        yield* popup.open(Panel)
        yield* popup.expectAction(Worker.Reset, { success: undefined })
        yield* popup.close()
      }),
  })
  expect(item).toMatchObject({
    id: "Reader",
    installation,
    covers: ["Overlay", "Panel", "Worker", "Worker/Add", "Worker/Reset"],
  })
  const steps: BrowserStep[] = []
  await Effect.runPromise(record(item, steps))
  expect(steps).toEqual([
    { op: "page.open", ...fixture, responses: [response] },
    { op: "page.expectScript", script: "Overlay" },
    {
      op: "page.expectAction",
      action: "Worker/Add",
      script: "Reader",
      payload: "41",
      success: { count: "42" },
    },
    { op: "popup.open", popup: "Panel" },
    { op: "popup.expectAction", action: "Worker/Reset", payload: null, success: null },
    { op: "popup.close" },
  ])
})

test("declared action failures use their own codecs and preserve the request", async () => {
  const item = Test.scenario("Failures", {
    target: Worker,
    installation,
    uses,
    covers: [Worker.Add, Worker.Connect],
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        const doc = yield* page.open(fixture)
        yield* doc.expectAction(Reader, Worker.Add, { payload: 9, error: { limit: 8 } })
        yield* popup.open(Panel)
        yield* popup.expectAction(Worker.Connect, { error: new Unavailable({ reason: "Offline" }) })
      }),
  })
  const steps: BrowserStep[] = []
  await Effect.runPromise(record(item, steps))
  expect(steps).toEqual([
    { op: "page.open", ...fixture },
    {
      op: "page.expectAction",
      script: "Reader",
      action: "Worker/Add",
      payload: "9",
      error: { limit: "8" },
    },
    { op: "popup.open", popup: "Panel" },
    {
      op: "popup.expectAction",
      action: "Worker/Connect",
      payload: null,
      error: { _tag: "Unavailable", reason: "Offline" },
    },
  ])
})

test("ambiguous, undeclared and malformed action expectations fail before sending", async () => {
  const secret = "private-error"
  const item = Test.scenario("InvalidReply", {
    target: Worker,
    installation,
    uses,
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        const doc = yield* page.open(fixture)
        yield* popup.open(Panel)
        const error = new Unavailable({ reason: secret })
        const mixed = { success: undefined, error }
        const extra = { limit: 1, private: secret }
        for (const invalid of [
          // @ts-expect-error a void success still needs an explicit expectation
          popup.expectAction(Worker.Connect, {}),
          // @ts-expect-error reply alternatives are exclusive even on a variable
          popup.expectAction(Worker.Connect, mixed),
          // @ts-expect-error an action with no declared error cannot expect a failure
          popup.expectAction(Worker.Reset, { error }),
          // @ts-expect-error only the declared domain error is accepted
          popup.expectAction(Worker.Connect, { error: secret }),
          popup.expectAction(Worker.Broken, { error: secret }),
          // @ts-expect-error the payload is still required on failure
          doc.expectAction(Reader, Worker.Add, { error: { limit: 1 } }),
          // @ts-expect-error the expected limit must be the decoded number
          doc.expectAction(Reader, Worker.Add, { payload: 1, error: { limit: secret } }),
          doc.expectAction(Reader, Worker.Add, { payload: 1, error: extra }),
        ]) {
          const failure = yield* Effect.flip(invalid)
          expect(failure.reason).toBe("InvalidStep")
          expect(JSON.stringify(failure)).not.toContain(secret)
        }
      }),
  })
  const steps: BrowserStep[] = []
  await Effect.runPromise(record(item, steps))
  expect(steps.map((step) => step.op)).toEqual(["page.open", "popup.open"])
})

test("a checkpoint spans the upgrade while old document and popup handles expire", async () => {
  const item = Test.scenario("Upgrade", {
    target: Worker,
    installation: upgrade,
    uses,
    run: ({ storage, extension, page, popup }) =>
      Effect.gen(function* () {
        yield* extension.installPrevious()
        yield* storage.seed({ "local.items": { entries: [{ count: 1 }] } })
        const saved = yield* storage.checkpoint(["local.items"])
        expect(JSON.stringify(saved)).toBe("{}")
        const old = yield* page.open(fixture)
        yield* popup.open(Panel)
        yield* extension.upgrade()
        yield* extension.expectSameId()
        const stale = yield* Effect.flip(
          old.expectAction(Reader, Worker.Add, { payload: 1, success: { count: 2 } }),
        )
        expect(stale.reason).toBe("StaleDocument")
        expect(
          (yield* Effect.flip(popup.expectAction(Worker.Reset, { success: undefined }))).reason,
        ).toBe("InvalidStep")
        yield* storage.expectRaw("local.items", ["entries", 0], { count: 1 })
        const doc = yield* page.open(fixture)
        const next = yield* page.navigate(fixture)
        expect((yield* Effect.flip(doc.expectScript(Reader))).reason).toBe("StaleDocument")
        yield* next.expectScript(Reader)
        yield* storage.expectUnchanged(saved, { for: "2 seconds" })
      }),
  })
  const steps: BrowserStep[] = []
  await Effect.runPromise(record(item, steps))
  expect(steps).toEqual([
    { op: "extension.installPrevious" },
    { op: "storage.seed", values: { "local.items": { entries: [{ count: 1 }] } } },
    { op: "storage.checkpoint", keys: ["local.items"], token: 1 },
    { op: "page.open", ...fixture },
    { op: "popup.open", popup: "Panel" },
    { op: "extension.upgrade" },
    { op: "extension.expectSameId" },
    { op: "storage.expectRaw", key: "local.items", path: ["entries", 0], expected: { count: 1 } },
    { op: "page.open", ...fixture },
    { op: "page.navigate", ...fixture },
    { op: "page.expectScript", script: "Reader" },
    { op: "storage.expectUnchanged", token: 1, millis: 2000 },
  ])
})

test("replaying a registration cannot redeem a checkpoint from an earlier run", async () => {
  let previous: Test.StorageCheckpoint | undefined
  const item = Test.scenario("Local", {
    target: Worker,
    installation,
    uses,
    run: ({ storage }) =>
      Effect.gen(function* () {
        const local = yield* storage.checkpoint(["items"])
        if (previous) yield* storage.expectUnchanged(previous)
        previous = local
        yield* storage.expectUnchanged(local)
      }),
  })
  const steps: BrowserStep[] = []
  await Effect.runPromise(record(item, steps))
  const error = await Effect.runPromise(Effect.flip(record(item, steps)))
  expect(error).toMatchObject({ operation: "storage.expectUnchanged", reason: "InvalidStep" })
  expect(steps).toEqual([
    { op: "storage.checkpoint", keys: ["items"], token: 1 },
    { op: "storage.expectUnchanged", token: 1, millis: 0 },
    { op: "storage.checkpoint", keys: ["items"], token: 1 },
  ])
})

test("require the previous package first and same-ID proof before completion", async () => {
  const steps: BrowserStep[] = []
  const fail = (item: BrowserScenario) => Effect.runPromise(Effect.flip(record(item, steps)))
  const spec = { target: Worker, installation: upgrade, uses }
  expect(
    await fail(Test.scenario("Early", { ...spec, run: ({ page }) => page.open(fixture) })),
  ).toMatchObject({ operation: "page.open", reason: "InvalidStep" })
  expect(
    await fail(
      Test.scenario("Fresh", {
        ...spec,
        installation,
        run: ({ extension }) => extension.installPrevious(),
      }),
    ),
  ).toMatchObject({ operation: "extension.installPrevious", reason: "InvalidStep" })
  expect(
    await fail(
      Test.scenario("Unproven", {
        ...spec,
        run: ({ extension }) =>
          Effect.gen(function* () {
            yield* extension.installPrevious()
            yield* extension.upgrade()
          }),
      }),
    ),
  ).toMatchObject({ operation: "extension.expectSameId", reason: "InvalidStep" })
  expect(steps).toEqual([{ op: "extension.installPrevious" }, { op: "extension.upgrade" }])
})

test("opening an installed page does not require retaining the handle", async () => {
  const steps: BrowserStep[] = []
  const item = Test.scenario("Open", {
    target: Reader,
    installation,
    uses,
    run: ({ page }) =>
      Effect.gen(function* () {
        yield* page.open(fixture)
        const next = yield* page.navigate(fixture)
        const failure = yield* Effect.flip(page.navigate(fixture))
        expect(failure.reason).toBe("DriverFailed")
        expect((yield* Effect.flip(next.expectScript(Reader))).reason).toBe("StaleDocument")
      }),
  })
  await Effect.runPromise(
    runScenario(item, (step) => {
      steps.push(step)
      return steps.length === 3 ? Effect.fail("interrupted navigation") : Effect.void
    }),
  )
  expect(steps.map((step) => step.op)).toEqual(["page.open", "page.navigate", "page.navigate"])
})

test("installed services fail closed without leaking step or driver values", async () => {
  const secret = "private-test-value"
  const store = Chrome.Storage(secret, { version: 1, schema: Schema.Int })
  const steps: BrowserStep[] = []
  const item = Test.scenario("Reject", {
    target: Reader,
    installation,
    uses,
    run: ({ page, storage }) =>
      Effect.gen(function* () {
        const doc = yield* page.open(fixture)
        const saved = yield* storage.checkpoint([secret])
        for (const effect of [
          page.open(fixture),
          page.navigate({ ...fixture, url: "https://elsewhere.test/document" }),
          storage.expectRaw(secret, [-1], secret),
          storage.expect(store, 0.5),
          storage.expectUnchanged(saved, { for: "6 seconds" }),
          doc.expectAction(Overlay, Worker.Add, { payload: 0, success: { count: 1 } }),
          // @ts-expect-error the decoded action payload must be a number
          doc.expectAction(Reader, Worker.Add, { payload: secret, success: { count: 1 } }),
          // @ts-expect-error the decoded success must match its schema
          doc.expectAction(Reader, Worker.Add, { payload: 1, success: { count: secret } }),
        ]) {
          const failure = yield* Effect.flip(effect)
          expect(failure.reason).toBe("InvalidStep")
          expect(JSON.stringify(failure)).not.toContain(secret)
        }
      }),
  })
  await Effect.runPromise(record(item, steps))
  expect(steps.map((step) => step.op)).toEqual(["page.open", "storage.checkpoint"])
  const failed = await Effect.runPromise(
    // @effect-diagnostics-next-line globalErrorInEffectFailure:off -- Exercise redaction of untyped driver failures.
    Effect.flip(runScenario(item, () => Effect.fail(new Error(secret)))),
  )
  expect(failed).toMatchObject({ operation: "page.open", reason: "DriverFailed" })
  expect(failed).not.toHaveProperty("cause")
  const legacy = Test.scenario("Legacy", {
    target: Panel,
    uses: { page: Test.Page },
    run: ({ page }) => page.open(fixture),
  })
  expect(await Effect.runPromise(Effect.flip(record(legacy, [])))).toMatchObject({
    reason: "InvalidStep",
  })
})

test("installation metadata allows only exact origins, digests and stable IDs", () => {
  const decode = Schema.decodeUnknownOption(Installation, { onExcessProperty: "error" })
  for (const invalid of [
    { ...installation, network: "online" },
    { ...installation, previous: { sha256: "abc" } },
    { ...upgrade, previous: { ...upgrade.previous, path: "secret" } },
    { ...installation, origins: [origin, origin] },
    ...[
      "file:///",
      "https://*.test",
      `${origin}/path`,
      "https://u:p@fixture.test",
      `${origin}#fragment`,
    ].map((url) => ({ ...installation, origins: [url] })),
  ])
    expect(decode(invalid)._tag).toBe("None")
  for (const invalid of [["Reader", "Reader"], ["/Reader"], ["Worker/Add/more"], ["Worker/0"]])
    expect(Schema.is(Covers)(invalid)).toBe(false)
  expect(() =>
    Test.scenario("Mixed", {
      target: Worker,
      installation,
      uses: { keyboard: Test.Keyboard },
      run: () => Effect.void,
    }),
  ).toThrow("Invalid browser scenario")
})

test("strict IPC steps reject ambiguous routes, malformed actions and invalid storage data", () => {
  const decode = Schema.decodeUnknownOption(BrowserStep, { onExcessProperty: "error" })
  const open = { op: "page.open", ...fixture } as const
  expect(isFixturePage(open, installation)).toBe(true)
  expect(isFixturePage(open, { ...installation, origins: [] })).toBe(false)
  for (const caller of [
    { op: "page.expectAction", script: "Reader" },
    { op: "popup.expectAction" },
  ]) {
    const request = { ...caller, action: "Worker/Connect", payload: null }
    expect(Schema.is(BrowserStep)(request)).toBe(false)
    expect(Schema.is(BrowserStep)({ ...request, success: null, error: null })).toBe(false)
    expect(decode({ ...request, success: null, error: undefined })._tag).toBe("None")
    expect(decode({ ...request, error: 1n })._tag).toBe("None")
    expect(decode({ ...request, error: null })._tag).toBe("Some")
  }
  for (const invalid of [
    { op: "extension.upgrade", path: "no" },
    { ...open, url: "file:///tmp/file" },
    { ...open, url: "https://name@fixture.test" },
    { ...open, url: `${origin}/#` },
    { ...open, responses: [response, response] },
    { ...open, responses: [{ ...response, url: fixture.url }] },
    { ...open, responses: [{ ...response, url: "https://other.test/items" }] },
    { ...open, responses: [{ ...response, json: undefined }] },
    { op: "page.expectScript", script: "Worker/Bad" },
    { op: "page.expectAction", action: "Worker/Add", script: "Reader", payload: null },
    { op: "popup.expectAction", action: "Worker", payload: null, success: true },
    { op: "storage.seed", values: {} },
    { op: "storage.seed", values: { a: Infinity } },
    { op: "storage.expectRaw", key: "items", path: [0.2], expected: null },
    { op: "storage.checkpoint", keys: ["items", "items"], token: 1 },
    { op: "storage.checkpoint", keys: [], token: 1 },
    { op: "storage.expectUnchanged", token: 0, millis: 0 },
    { op: "storage.expectUnchanged", token: 1, millis: 5001 },
  ])
    expect(decode(invalid)._tag).toBe("None")
})

Test.scenario("Types", {
  target: Overlay,
  installation,
  uses,
  run: ({ popup, storage }) => {
    // @ts-expect-error content actions cannot be invoked as worker methods
    void popup.expectAction(Reader.Read, { success: undefined })
    // @ts-expect-error non-void payloads are required
    void popup.expectAction(Worker.Add, { success: { count: 1 } })
    // @ts-expect-error authors cannot substitute a wire token for an opaque checkpoint
    void storage.expectUnchanged(1)
    // @ts-expect-error storage paths only accept string or integer segments
    void storage.expectRaw("a", [true], 1)
    return Effect.void
  },
})
test("worker actions cannot be scenario targets", () => {
  expect(() => {
    // @ts-expect-error worker actions are covered operations, not scenario targets
    Test.scenario("NoAction", { target: Worker.Add, installation, uses, run: () => Effect.void })
  }).toThrow("Invalid browser scenario")
})
