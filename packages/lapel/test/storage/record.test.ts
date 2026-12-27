import { afterEach, expect, mock, test } from "bun:test"
import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema } from "effect"
import { Bindings, discover, type Host, resolve } from "../../src/binding.ts"
import { Extension } from "../../src/index.ts"
import { plan } from "../../src/plan.ts"

const original = Object.getOwnPropertyDescriptor(globalThis, "chrome")
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "chrome", original)
  else Reflect.deleteProperty(globalThis, "chrome")
})

function install(items: Record<string, unknown>) {
  const local = {
    get: mock(
      async (keys: string[]): Promise<unknown> =>
        Object.fromEntries(
          keys.filter((key) => Object.hasOwn(items, key)).map((key) => [key, items[key]]),
        ),
    ),
    set: mock(async (patch: Record<string, unknown>) => {
      Object.assign(items, patch)
    }),
  }
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: { storage: { local } } })
  return local
}

const Preferences = Browser.Storage.record("Preferences", {
  area: "local",
  fields: {
    capture: Schema.Boolean,
    debug: Schema.Boolean,
    count: Schema.NumberFromString.check(Schema.isGreaterThanOrEqualTo(0)),
    position: Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
  },
})
const uses = { read: Preferences.read, write: Preferences.write }
function clients(host: Host) {
  return Effect.runSync(
    Effect.provideService(resolve(uses, host), Bindings, {
      mode: "live",
      host,
      allowed: new Set(["StorageRecord/Preferences/read", "StorageRecord/Preferences/write"]),
    }),
  )
}

test("a damaged field cannot restore an opt-out or expose unrelated data", async () => {
  const local = install({
    capture: false,
    count: "private malformed value",
    debug: undefined,
    token: "private",
  })
  const snapshot = await Effect.runPromise(clients("worker").read())
  expect(snapshot).toEqual({
    capture: { _tag: "Present", value: false },
    count: { _tag: "Malformed" },
    debug: { _tag: "Malformed" },
    position: { _tag: "Missing" },
  })
  expect(local.get).toHaveBeenCalledWith(["capture", "count", "debug", "position"])
  expect(local.set).not.toHaveBeenCalled()
})

test("a patch touches only requested keys and uses their existing wire format", async () => {
  const items = { capture: false, debug: "bad", count: "0", token: "private" }
  const local = install(items)
  await Effect.runPromise(clients("content").write({ count: 7, position: { x: 1, y: 2 } }))
  expect(local.get).not.toHaveBeenCalled()
  expect(local.set).toHaveBeenCalledTimes(1)
  expect(local.set).toHaveBeenCalledWith({ count: "7", position: { x: 1, y: 2 } })
  expect(items).toMatchObject({ capture: false, debug: "bad", token: "private" })
  expect(await Effect.runPromise(clients("popup").read())).toEqual({
    capture: { _tag: "Present", value: false },
    count: { _tag: "Present", value: 7 },
    debug: { _tag: "Malformed" },
    position: { _tag: "Present", value: { x: 1, y: 2 } },
  })
})

test("invalid and undeclared keys fail the entire patch before any write", async () => {
  const local = install({ capture: false })
  const { write } = clients("popup")
  for (const patch of [
    { capture: true, count: -1 },
    { capture: true, token: "private" },
    { capture: true, [Symbol()]: "private" },
    { capture: true, position: { x: 1, y: 2, other: 3 } },
    { capture: true, position: { x: 1, y: Infinity } },
    {},
  ]) {
    expect(await Effect.runPromise(Effect.flip(write(patch)))).toMatchObject({
      _tag: "StorageError",
      reason: "EncodeFailed",
      key: "Preferences",
    })
  }
  expect(local.set).not.toHaveBeenCalled()
})

test("a raw write never silently converts unsupported data or omits a cleared value", async () => {
  const Pairing = Browser.Storage.record("Pairing", {
    area: "local",
    fields: { token: Schema.NullOr(Schema.String), metadata: Schema.Unknown },
  })
  const items: Record<string, unknown> = { token: "private" }
  const local = install(items)
  const write = Effect.runSync(
    Effect.provideService(Pairing.write, Bindings, {
      mode: "live",
      host: "worker",
      allowed: new Set(["StorageRecord/Pairing/write"]),
    }),
  )
  for (const metadata of [undefined, { nested: Infinity }, 1n]) {
    expect(await Effect.runPromise(Effect.flip(write({ token: null, metadata })))).toMatchObject({
      reason: "EncodeFailed",
    })
  }
  expect(local.set).not.toHaveBeenCalled()
  await Effect.runPromise(write({ token: null }))
  expect(items).toEqual({ token: null })
})

test("inaccessible storage fails the record without leaking browser errors or replaying writes", async () => {
  const local = install({})
  const { read, write } = clients("worker")
  local.get.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce([])
  local.set.mockRejectedValueOnce(new Error("private"))
  for (const error of [
    await Effect.runPromise(Effect.flip(read())),
    await Effect.runPromise(Effect.flip(read())),
  ]) {
    expect(Schema.encodeSync(Browser.StorageError)(error)).toEqual({
      _tag: "StorageError",
      key: "Preferences",
      reason: "ReadFailed",
    })
  }
  expect(
    Schema.encodeSync(Browser.StorageError)(
      await Effect.runPromise(Effect.flip(write({ capture: false }))),
    ),
  ).toEqual({
    _tag: "StorageError",
    key: "Preferences",
    reason: "WriteFailed",
  })
  expect(local.set).toHaveBeenCalledTimes(1)
})

const build = (roots: Extension.Definition["roots"]) =>
  plan(Extension.make("Reader", { name: "Reader", version: "1" }, roots))

test("reachable storage plans show record ownership, raw keys and per-host permission reasons", async () => {
  expect((await Effect.runPromise(build(Effect.void))).manifest.permissions).toEqual([])
  const graph = await Effect.runPromise(
    build(
      Effect.all([
        discover("Restore", "worker", Preferences.read),
        discover("Save", "content", Preferences.write),
        discover("Show", "popup", Preferences.read),
      ]),
    ),
  )
  expect(graph.manifest.permissions).toEqual(["storage"])
  expect(graph.permissions.storage).toHaveLength(3)
  expect(graph.resources).toContainEqual({
    id: "Reader/StorageRecord/Preferences",
    type: "Browser.Storage.record",
  })
  for (const key of Preferences.keys) {
    expect(graph.resources).toContainEqual({
      id: `Reader/Storage/${key}`,
      type: "Browser.Storage.field",
    })
  }
})

test("overlapping local declarations are rejected in either order", async () => {
  const raw = Browser.Storage.record("Other", {
    area: "local",
    fields: { capture: Schema.Boolean },
  })
  const versioned = Browser.Storage("capture", { version: 1, schema: Schema.Boolean })
  for (const other of [raw.write, versioned.write]) {
    for (const routes of [
      [Preferences.read, other],
      [other, Preferences.read],
    ]) {
      const roots = discover("Read", "content", Effect.all(routes))
      expect((await Effect.runPromise(Effect.flip(build(roots)))).message).toContain(
        "Storage/capture",
      )
    }
  }
})

test("invalid record declarations fail planning before storage access", async () => {
  for (const declaration of [
    Browser.Storage.record("Bad/Name", { area: "local", fields: { ok: Schema.String } }),
    Browser.Storage.record("Empty", { area: "local", fields: {} }),
    Browser.Storage.record("BadKey", { area: "local", fields: { "bad/name": Schema.String } }),
  ]) {
    const roots = discover("Read", "popup", declaration.read)
    expect(await Effect.runPromise(Effect.flip(build(roots)))).toMatchObject({ _tag: "PlanError" })
  }
})
