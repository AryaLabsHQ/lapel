import { afterEach, expect, mock, test } from "bun:test"
import { Effect, Schema, SchemaGetter } from "effect"
import { Bindings, discover } from "../../src/binding.ts"
import { Storage, StorageError } from "../../src/chrome/storage.ts"
import { Extension } from "../../src/index.ts"
import { plan } from "../../src/plan.ts"

const original = Object.getOwnPropertyDescriptor(globalThis, "chrome")
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "chrome", original)
  else Reflect.deleteProperty(globalThis, "chrome")
})

function installStorage(items: Record<string, unknown>) {
  const local = {
    get: mock(async (key: string) => (Object.hasOwn(items, key) ? { [key]: items[key] } : {})),
    set: mock(async (updates: Record<string, unknown>) => {
      Object.assign(items, updates)
    }),
  }
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: { storage: { local } } })
  return local
}

const FontSize = Storage("fontSize", {
  version: 3,
  schema: Schema.NumberFromString.check(Schema.isGreaterThan(0)),
  migrations: {
    1: Schema.Number,
    2: Schema.Struct({ size: Schema.Number }).pipe(
      Schema.decodeTo(Schema.Number, {
        decode: SchemaGetter.transform(({ size }) => size),
        encode: SchemaGetter.transform((size) => ({ size })),
      }),
    ),
  },
})

const clients = (host: "content" | "popup") =>
  Effect.runSync(
    Effect.provideService(Effect.all({ read: FontSize.read, write: FontSize.write }), Bindings, {
      mode: "live",
      host,
      allowed: new Set(["Storage/fontSize/read", "Storage/fontSize/write"]),
    }),
  )

test("both hosts decode old records without overwriting them and explicitly write the latest format", async () => {
  const items: Record<string, unknown> = { fontSize: { version: 1, value: 12 } }
  const local = installStorage(items)
  const popup = clients("popup")
  const content = clients("content")
  expect(await Effect.runPromise(popup.read())).toBe(12)
  local.get.mockResolvedValueOnce({ fontSize: { version: 2, value: { size: 14 } } })
  expect(await Effect.runPromise(content.read())).toBe(14)
  expect(local.set).not.toHaveBeenCalled()
  await Effect.runPromise(popup.write(16))
  expect(items.fontSize).toEqual({ version: 3, value: "16" })
  expect(await Effect.runPromise(content.read())).toBe(16)
  await Effect.runPromise(content.write(18))
  expect(await Effect.runPromise(popup.read())).toBe(18)
})

test("missing, malformed, out-of-range migrated and newer data remain distinguishable and intact", async () => {
  const local = installStorage({})
  const { read, write } = clients("content")
  const failure = () => Effect.runPromise(Effect.flip(read()))
  expect(await failure()).toMatchObject({
    _tag: "StorageError",
    key: "fontSize",
    reason: "Missing",
  })
  for (const fontSize of [
    null,
    { version: 0, value: 5 },
    { version: 1, value: -2 },
    { version: 2, value: { size: "wrong" } },
    { version: 3, value: 5 },
    { version: 3 },
  ]) {
    local.get.mockResolvedValueOnce({ fontSize })
    expect(await failure()).toMatchObject({ reason: "Malformed" })
  }
  local.get.mockResolvedValueOnce({ fontSize: { version: 4, value: "5" } })
  const error = await failure()
  expect(Schema.encodeSync(StorageError)(error)).toEqual({
    _tag: "StorageError",
    reason: "UnsupportedVersion",
    key: "fontSize",
    version: 4,
  })
  expect(await Effect.runPromise(Effect.flip(write(-1)))).toMatchObject({ reason: "EncodeFailed" })
  expect(local.set).not.toHaveBeenCalled()
})

test("Chrome failures stay in the typed channel and a rejected write is never replayed", async () => {
  const local = installStorage({})
  local.get.mockRejectedValueOnce(new Error("Storage unavailable"))
  local.set.mockRejectedValueOnce(new Error("Quota exceeded"))
  const { read, write } = clients("popup")
  expect(await Effect.runPromise(Effect.flip(read()))).toMatchObject({ reason: "ReadFailed" })
  expect(await Effect.runPromise(Effect.flip(write(14)))).toMatchObject({ reason: "WriteFailed" })
  expect(local.set).toHaveBeenCalledTimes(1)
})

const buildPlan = (roots: Extension.Definition["roots"]) =>
  plan(Extension.make("Reader", { name: "Reader", version: "1" }, roots))

test("only reachable bindings grant storage access and one key has one owner", async () => {
  const unused = await Effect.runPromise(buildPlan(Effect.void))
  expect(unused.manifest.permissions).toEqual([])
  const routes = Effect.all([
    discover("Display", "content", FontSize.read),
    discover("Choose", "popup", FontSize.write),
  ])
  const graph = await Effect.runPromise(buildPlan(routes))
  expect(graph.manifest.permissions).toEqual(["storage"])
  expect(graph.permissions.storage).toHaveLength(2)
  expect(graph.resources).toHaveLength(1)
  const conflict = Storage("fontSize", { version: 1, schema: Schema.Boolean })
  const duplicate = discover("Display", "content", Effect.all([FontSize.read, conflict.read]))
  expect((await Effect.runPromise(Effect.flip(buildPlan(duplicate)))).message).toContain("fontSize")
})

test("invalid versions fail planning before Chrome is needed", async () => {
  for (const declaration of [
    Storage("a", { version: 0, schema: Schema.Int }),
    Storage("b", { version: 1, schema: Schema.Int, migrations: { 1: Schema.Int } }),
    Storage("c", { version: 2, schema: Schema.Int, migrations: { 3: Schema.Int } }),
  ]) {
    const roots = discover("Reader", "popup", declaration.read)
    expect(await Effect.runPromise(Effect.flip(buildPlan(roots)))).toMatchObject({
      _tag: "PlanError",
    })
  }
})
