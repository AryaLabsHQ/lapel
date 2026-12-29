import { afterEach, expect, mock, test } from "bun:test"
import * as Browser from "@lapeljs/core/browser"
import { Deferred, Effect, Fiber, Schema, type Scope, Stream } from "effect"
import { Bindings, discover, resolve, type Uses } from "../../src/binding.ts"
import { Extension } from "../../src/index.ts"
import { plan } from "../../src/plan.ts"

const original = Object.getOwnPropertyDescriptor(globalThis, "chrome")
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "chrome", original)
  else Reflect.deleteProperty(globalThis, "chrome")
})

type Area = "local" | "sync"
type Listener = (changes: Record<string, { newValue?: unknown }>, area: string) => void

/** Both storage areas. Like Chrome, only values that really change are announced. */
function install() {
  const listeners = new Set<Listener>()
  const emit = (area: string, changes: Record<string, { newValue?: unknown }>) => {
    for (const listener of listeners) listener(changes, area)
  }
  const area = (name: Area) => {
    const items = new Map<string, unknown>()
    const put = (updates: Record<string, unknown>) => {
      const changes: [string, { newValue?: unknown }][] = []
      for (const [key, value] of Object.entries(updates)) {
        if (items.has(key) && Bun.deepEquals(items.get(key), value)) continue
        items.set(key, value)
        changes.push([key, { newValue: value }])
      }
      if (changes.length) emit(name, Object.fromEntries(changes))
    }
    return {
      items,
      put,
      get: mock(async (keys: string | string[] | null): Promise<Record<string, unknown>> =>
        Object.fromEntries(
          (keys === null ? [...items.keys()] : [keys].flat())
            .filter((key) => items.has(key))
            .map((key) => [key, items.get(key)]),
        ),
      ),
      set: mock(async (updates: Record<string, unknown>) => put(updates)),
      remove: mock(async (keys: string[]) => {
        const removed = keys.filter((key) => items.delete(key))
        if (removed.length) emit(name, Object.fromEntries(removed.map((key) => [key, {}])))
      }),
    }
  }
  const local = area("local")
  const sync = area("sync")
  const onChanged = {
    addListener: (listener: Listener) => void listeners.add(listener),
    removeListener: mock((listener: Listener) => void listeners.delete(listener)),
  }
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { storage: { local, sync, onChanged } },
  })
  return { local, sync, listeners, onChanged, emit }
}

const Count = Schema.NumberFromString.check(Schema.isGreaterThanOrEqualTo(0))
const Pages = Browser.Storage.collection("Pages", { area: "local", prefix: "p:", schema: Count })
const Settings = Browser.Storage.record("Settings", {
  area: "sync",
  fields: { count: Count, label: Schema.String },
})
const Zoom = Browser.Storage("zoom", {
  area: "sync",
  version: 2,
  schema: Count,
  migrations: { 1: Schema.Number },
})

const clients = <const U extends Uses<"worker">>(uses: U, allowed: readonly string[]) =>
  Effect.runSync(
    Effect.provideService(resolve(uses, "worker"), Bindings, {
      mode: "live",
      host: "worker",
      allowed: new Set(allowed),
    }),
  )
const operations = (owner: string, names: readonly string[]) =>
  names.map((name) => `${owner}/${name}`)
const pages = () =>
  clients(
    {
      read: Pages.read,
      entries: Pages.entries,
      write: Pages.write,
      remove: Pages.remove,
      changes: Pages.changes,
    },
    operations("StorageCollection/Pages", ["read", "entries", "write", "remove", "changes"]),
  )
const settings = () =>
  clients(
    {
      read: Settings.read,
      write: Settings.write,
      remove: Settings.remove,
      changes: Settings.changes,
    },
    operations("StorageRecord/Settings", ["read", "write", "remove", "changes"]),
  )
const zoom = () =>
  clients(
    { read: Zoom.read, write: Zoom.write, remove: Zoom.remove, changes: Zoom.changes },
    operations("SyncStorage/zoom", ["read", "write", "remove", "changes"]),
  )

const run = Effect.runPromise
const present = <A>(value: A) => ({ _tag: "Present" as const, value })
const missing = { _tag: "Missing" } as Browser.StorageField<never>
const malformed = { _tag: "Malformed" } as Browser.StorageField<never>

test("collection keys chosen at run time stay ordinary entries under the prefix", async () => {
  const { local, sync } = install()
  const { read, entries, write, remove } = pages()
  local.items.set("other", "1")
  local.items.set("p", "1")
  const keys = [
    "__proto__",
    "constructor",
    "hasOwnProperty",
    "",
    "a/b",
    "p:nested",
    "https://example.test/?q=1#f",
  ]
  for (const key of keys) expect(await run(read(key))).toEqual(missing)
  for (const [index, key] of keys.entries()) await run(write(key, index))
  expect([...local.items.keys()].sort()).toEqual(
    ["other", "p", ...keys.map((key) => `p:${key}`)].sort(),
  )
  expect(sync.items.size).toBe(0)
  for (const [index, key] of keys.entries()) expect(await run(read(key))).toEqual(present(index))
  expect(await run(entries())).toEqual(new Map(keys.map((key, index) => [key, present(index)])))
  await run(remove(keys))
  expect([...local.items.keys()]).toEqual(["other", "p"])
  local.remove.mockClear()
  await run(remove([]))
  expect(local.remove).not.toHaveBeenCalled()
})

test("a prefix and key that spell __proto__ still name one own property", async () => {
  const Odd = Browser.Storage.collection("Odd", { area: "local", prefix: "__", schema: Count })
  const { local } = install()
  const { read, write, entries } = clients(
    { read: Odd.read, write: Odd.write, entries: Odd.entries },
    operations("StorageCollection/Odd", ["read", "write", "entries"]),
  )
  await run(write("proto__", 1))
  expect([...local.items.keys()]).toEqual(["__proto__"])
  expect(await run(read("proto__"))).toEqual(present(1))
  expect([...(await run(entries())).keys()]).toEqual(["proto__"])
})

test("invalid stored entries are reported one by one and never rewritten", async () => {
  const { local } = install()
  const { read, entries, write } = pages()
  const values = { good: "1", negative: "-1", number: 1, nothing: null, gap: undefined }
  for (const [key, value] of Object.entries(values)) local.items.set(`p:${key}`, value)
  expect(await run(entries())).toEqual(
    new Map<string, Browser.StorageField<number>>([
      ["good", present(1)],
      ["negative", malformed],
      ["number", malformed],
      ["nothing", malformed],
      ["gap", malformed],
    ]),
  )
  expect(await run(read("negative"))).toEqual(malformed)
  expect(await run(Effect.flip(write("good", -1)))).toMatchObject({ reason: "EncodeFailed" })
  expect(local.set).not.toHaveBeenCalled()
})

test("collection failures name the declaration without the key or the browser's text", async () => {
  const { local } = install()
  const { read, entries, write, remove } = pages()
  local.get.mockRejectedValue(new Error("private"))
  local.set.mockRejectedValue(new Error("private"))
  local.remove.mockRejectedValue(new Error("private"))
  const key = "https://private.test/"
  for (const [operation, reason] of [
    [read(key), "ReadFailed"],
    [entries(), "ReadFailed"],
    [write(key, 1), "WriteFailed"],
    [remove([key]), "WriteFailed"],
  ] as const) {
    const error = await run(Effect.flip(operation as Effect.Effect<unknown, Browser.StorageError>))
    expect(Schema.encodeSync(Browser.StorageError)(error)).toEqual({
      _tag: "StorageError",
      key: "Pages",
      reason,
    })
  }
})

test("sync and local values never cross, and removal touches only the named keys", async () => {
  const { local, sync } = install()
  local.items.set("count", "9")
  local.items.set("zoom", { version: 2, value: "9" })
  const record = settings()
  const versioned = zoom()
  await run(record.write({ count: 1, label: "a" }))
  await run(versioned.write(2))
  expect([...sync.items.keys()].sort()).toEqual(["count", "label", "zoom"])
  expect(local.set).not.toHaveBeenCalled()
  await run(record.remove(["count"]))
  expect(await run(record.read())).toEqual({ count: missing, label: present("a") })
  // @ts-expect-error Only declared fields can be removed.
  expect(await run(Effect.flip(record.remove(["label", "zoom"])))).toMatchObject({
    reason: "EncodeFailed",
  })
  await run(record.remove([]))
  expect(sync.remove).toHaveBeenCalledTimes(1)
  await run(versioned.remove())
  expect(await run(Effect.flip(versioned.read()))).toMatchObject({ reason: "Missing" })
  expect([...sync.items.keys()]).toEqual(["label"])
  expect([...local.items.keys()]).toEqual(["count", "zoom"])
})

/** Collect a stream in the background once its listener is attached. */
const follow = <A>(listeners: Set<Listener>, changes: Stream.Stream<A>) =>
  Effect.gen(function* () {
    const seen: A[] = []
    const fiber = yield* changes.pipe(
      Stream.runForEach((change) => Effect.sync(() => seen.push(change))),
      Effect.forkScoped,
    )
    const before = listeners.size
    while (listeners.size === before) yield* Effect.yieldNow
    return { seen, fiber }
  })
// Long enough for a woken subscriber to decode what it was handed.
const drain = Effect.promise(() => Bun.sleep(5))
const scoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect))

test("streams listen only while they run", () => {
  const { listeners, onChanged } = install()
  const { changes } = pages()
  settings()
  expect(listeners.size).toBe(0)
  return scoped(
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* follow(listeners, changes)
          yield* follow(listeners, changes)
          expect(listeners.size).toBe(2)
        }),
      )
      expect(listeners.size).toBe(0)
      const { fiber } = yield* follow(listeners, changes)
      // An invalidated extension throws while detaching. Closing still succeeds.
      onChanged.removeListener.mockImplementationOnce(() => {
        throw new Error("Extension context invalidated")
      })
      expect((yield* Fiber.interrupt(fiber).pipe(Effect.exit))._tag).toBe("Success")
    }),
  )
})

test("each stream reports only its own keys in its own area", () => {
  const { local, sync, listeners, emit } = install()
  return scoped(
    Effect.gen(function* () {
      const collection = yield* follow(listeners, pages().changes)
      const record = yield* follow(listeners, settings().changes)
      const versioned = yield* follow(listeners, zoom().changes)
      // The same keys in the other area, and undeclared keys, are someone else's.
      local.put({ count: "1", label: "x", zoom: { version: 2, value: "1" }, other: 1, p: 1 })
      sync.put({ "p:a": "1", other: 1 })
      emit("session", { count: { newValue: "1" }, "p:a": { newValue: "1" } })
      yield* drain
      expect([collection.seen, record.seen, versioned.seen]).toEqual([[], [], []])

      local.put({ "p:a": "1", "p:b": "bad" })
      sync.put({ count: "2", label: 3, zoom: { version: 1, value: 4 } })
      yield* drain
      yield* Effect.promise(() => local.remove(["p:a"]))
      yield* Effect.promise(() => sync.remove(["count", "zoom"]))
      yield* drain
      expect(collection.seen).toEqual([
        new Map<string, Browser.StorageField<number>>([
          ["a", present(1)],
          ["b", malformed],
        ]),
        new Map<string, Browser.StorageField<number>>([["a", missing]]),
      ])
      expect(record.seen).toEqual([{ count: present(2), label: malformed }, { count: missing }])
      expect(versioned.seen).toEqual([present(4), missing])
    }),
  )
})

test("external values the schema cannot read arrive as Malformed without ending the stream", () => {
  const { sync, listeners } = install()
  return scoped(
    Effect.gen(function* () {
      const { seen } = yield* follow(listeners, zoom().changes)
      for (const value of [
        null,
        "5",
        { version: 2, value: "-1" },
        // A newer version cannot be told apart from damage in a change.
        { version: 3, value: "5" },
        { version: 2, value: "5" },
      ]) {
        sync.put({ zoom: value })
        yield* drain
      }
      expect(seen).toEqual([malformed, malformed, malformed, malformed, present(5)])
    }),
  )
})

test("a busy subscriber receives the latest value of every key that changed", () => {
  const { local, listeners } = install()
  return scoped(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const seen: ReadonlyMap<string, Browser.StorageField<number>>[] = []
      yield* pages().changes.pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => seen.push(change)).pipe(Effect.andThen(Deferred.await(gate))),
        ),
        Effect.forkScoped,
      )
      while (!listeners.size) yield* Effect.yieldNow
      local.put({ "p:first": "0" })
      while (!seen.length) yield* Effect.yieldNow
      local.put({ "p:kept": "1" })
      for (let value = 1; value <= 100; value++) local.put({ "p:busy": String(value) })
      local.put({ "p:gone": "1" })
      yield* Effect.promise(() => local.remove(["p:gone"]))
      yield* Deferred.succeed(gate, undefined)
      yield* drain
      expect(seen.slice(1)).toEqual([
        new Map<string, Browser.StorageField<number>>([
          ["kept", present(1)],
          ["busy", present(100)],
          ["gone", missing],
        ]),
      ])
    }),
  )
})

const build = (roots: Extension.Definition["roots"]) =>
  plan(Extension.make("Reader", { name: "Reader", version: "1" }, roots))
const both = (first: Uses<"worker">[string], second: Uses<"worker">[string]) =>
  Effect.all([
    discover("First", "worker", resolve({ first }, "worker")),
    discover("Second", "worker", resolve({ second }, "worker")),
  ])

const collection = (name: string, prefix: string, area: Area = "local") =>
  Browser.Storage.collection(name, { area, prefix, schema: Schema.String }).read
const versioned = (key: string, area: Area = "local") =>
  Browser.Storage(key, { area, version: 1, schema: Schema.String }).read
const record = (name: string, key: string, area: Area = "local") =>
  Browser.Storage.record(name, { area, fields: { [key]: Schema.String } }).read

test.each([
  ["a collection and a longer one", collection("A", "page"), collection("B", "page_")],
  ["two collections with one prefix", collection("A", "page:"), collection("B", "page:")],
  ["a collection and a record field", collection("A", "page"), record("B", "page_count")],
  ["a collection and a versioned value", collection("A", "page"), versioned("page")],
  ["synced collection and value", collection("A", "page", "sync"), versioned("pageSize", "sync")],
])("%s cannot both write the same keys", async (_, first, second) => {
  for (const roots of [both(first, second), both(second, first)]) {
    const error = await run(Effect.flip(build(roots)))
    expect(error.details?.code).toBe("LAPEL_STORAGE_KEYS")
  }
})

test("a key belongs to one raw declaration in each area", async () => {
  for (const [first, second] of [
    [record("A", "note"), record("B", "note")],
    [record("A", "note"), versioned("note")],
    [record("A", "note", "sync"), versioned("note", "sync")],
  ] as const) {
    expect(await run(Effect.flip(build(both(first, second))))).toMatchObject({ _tag: "PlanError" })
  }
})

test.each([
  ["the same collection prefix", collection("A", "page:"), collection("B", "page:", "sync")],
  ["the same record field", record("A", "note"), record("B", "note", "sync")],
  ["the same versioned key", versioned("note"), versioned("note", "sync")],
  ["a collection and a key", collection("A", "page"), versioned("page", "sync")],
  ["neighbouring keys", collection("A", "page:"), versioned("page")],
  ["sibling prefixes", collection("A", "page:"), collection("B", "pages:")],
])("%s can coexist when the keys cannot collide", async (_, first, second) => {
  const graph = await run(build(both(first, second)))
  expect(graph.manifest.permissions).toEqual(["storage"])
})

test("invalid collections and areas fail planning", async () => {
  const schema = Schema.String
  const area = "session" as "local"
  for (const read of [
    collection("Bad/Name", "a:"),
    collection("Empty", ""),
    Browser.Storage.collection("Area", { area, prefix: "a:", schema }).read,
    Browser.Storage.collection("Schema", { area: "local", prefix: "a:", schema: {} as never }).read,
    Browser.Storage("area", { area, version: 1, schema }).read,
    Browser.Storage.record("RecordArea", { area, fields: { a: schema } }).read,
  ]) {
    const roots = discover("Read", "worker", resolve({ read }, "worker"))
    expect(await run(Effect.flip(build(roots)))).toMatchObject({ _tag: "PlanError" })
  }
})

test("a change stream alone charges storage, and an unused declaration charges nothing", async () => {
  const unused = await run(build(Effect.as(Effect.void, Pages)))
  expect(unused.manifest.permissions).toEqual([])
  for (const changes of [Pages.changes, Settings.changes, Zoom.changes]) {
    const graph = await run(build(discover("Follow", "content", resolve({ changes }, "content"))))
    expect(graph.manifest.permissions).toEqual(["storage"])
  }
})
