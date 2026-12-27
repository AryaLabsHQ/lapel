import { expect, test } from "bun:test"
import * as Browser from "@lapeljs/core/browser"
import { Deferred, Effect, Exit, Fiber, Schedule, Schema } from "effect"
import { recordCodec } from "../../src/chrome/storage.ts"

const cold = { enabled: false, count: 0 }
const stored = { enabled: true, count: 2 }
const now = { startImmediately: true }

test("the application sees missing and malformed fields before it chooses a baseline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const preferences = Browser.Storage.record("Preferences", {
        area: "local",
        fields: { enabled: Schema.Boolean, count: Schema.Int },
      })
      const codec = preferences[recordCodec]
      const writes: unknown[] = []
      const makeCell = (raw: unknown) =>
        Browser.Storage.persistent({
          cold,
          read: codec.decode(raw).pipe(
            Effect.map(({ enabled, count }) => ({
              enabled: enabled._tag === "Missing" || (enabled._tag === "Present" && enabled.value),
              count: count._tag === "Present" ? count.value : 0,
            })),
          ),
          write: (state) =>
            Effect.map(codec.encode(state), (value) => {
              writes.push(value)
            }),
        })
      const missing = yield* makeCell({ count: 2 })
      const malformed = yield* makeCell({ count: 2, enabled: "bad" })
      yield* missing.restore
      yield* malformed.restore
      expect(missing.current()).toEqual(stored)
      expect(malformed.current()).toEqual({ enabled: false, count: 2 })
      expect(writes).toEqual([])
      yield* malformed.save()
      expect(writes).toEqual([{ enabled: false, count: 2 }])
    }),
  ))

test("concurrent restores share failure, keep cold state guarded and permit one new read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      let reads = 0
      const cell = yield* Browser.Storage.persistent({
        cold,
        read: Effect.gen(function* () {
          if (++reads === 1) {
            yield* Deferred.await(gate)
            return yield* Effect.fail("unavailable")
          }
          return stored
        }),
        write: () => Effect.die("no write during restore"),
      })
      expect(reads).toBe(0)
      const first = yield* Effect.forkChild(Effect.flip(cell.restore), now)
      const second = yield* Effect.forkChild(Effect.flip(cell.restore), now)
      cell.change({ enabled: true })
      expect(yield* cell.save({ enabled: true })).toBe(false)
      expect(cell.current()).toEqual(cold)
      expect(cell.restored()).toBe(false)
      expect(cell.committed()).toBeUndefined()
      expect(cell.dirty()).toBe(false)
      yield* Deferred.succeed(gate, undefined)
      expect(yield* Fiber.join(first)).toBe("unavailable")
      expect(yield* Fiber.join(second)).toBe("unavailable")
      expect(reads).toBe(1)
      expect(yield* cell.save()).toBe(false)
      yield* cell.restore
      expect(cell.restored()).toBe(true)
      expect(cell.committed()).toEqual(stored)
      cell.change({ enabled: false })
      yield* cell.restore
      expect(cell.current().enabled).toBe(false)
      expect(reads).toBe(2)
    }),
  ))

test("one interrupted restore waiter cannot cancel the other's read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<typeof stored>()
      let reads = 0
      const cell = yield* Browser.Storage.persistent({
        cold,
        read: Effect.suspend(() => {
          reads++
          return Deferred.await(gate)
        }),
        write: () => Effect.void,
      })
      const first = yield* Effect.forkChild(cell.restore, now)
      const second = yield* Effect.forkChild(cell.restore, now)
      yield* Fiber.interrupt(first)
      yield* Deferred.succeed(gate, stored)
      yield* Fiber.join(second)
      expect(cell.current()).toEqual(stored)
      expect(reads).toBe(1)
    }),
  ))

test("an abandoned read leaves the next caller free to restore", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let reads = 0
      const cell = yield* Browser.Storage.persistent({
        cold,
        read: Effect.suspend(() => (++reads === 1 ? Effect.never : Effect.succeed(stored))),
        write: () => Effect.void,
      })
      const first = yield* Effect.forkChild(cell.restore, now)
      yield* Fiber.interrupt(first)
      expect(cell.restored()).toBe(false)
      yield* cell.restore
      expect(cell.current()).toEqual(stored)
      expect(reads).toBe(2)
    }),
  ))

test("a stale success publishes only staged fields untouched by more recent edits", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const cell = yield* Browser.Storage.persistent({
        cold,
        read: Effect.succeed(stored),
        write: () => Deferred.await(gate),
      })
      yield* cell.restore
      const first = yield* Effect.forkChild(cell.save({ count: 3, enabled: false }), now)
      expect(cell.current()).toEqual(stored)
      cell.change({ enabled: false })
      cell.change({ enabled: true })
      yield* Deferred.succeed(gate, undefined)
      expect(yield* Fiber.join(first)).toBe(true)
      expect(cell.committed()).toEqual({ count: 3, enabled: false })
      expect(cell.current()).toEqual({ count: 3, enabled: true })
      expect(cell.dirty()).toBe(true)
      yield* cell.save()
      expect(cell.committed()).toEqual(cell.current())
      expect(cell.dirty()).toBe(false)
    }),
  ))

test("orderly interruption retains an accepted write and the pause queued behind it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const writes: (typeof stored)[] = []
      const cell = yield* Browser.Storage.persistent({
        cold,
        read: Effect.succeed(stored),
        write: (value) => {
          writes.push(value)
          return Deferred.await(gate)
        },
      })
      yield* cell.restore
      const first = yield* Effect.forkChild(cell.save({ count: 3 }), now)
      const second = yield* Effect.forkChild(cell.save({ enabled: true }), now)
      cell.change({ enabled: false })
      first.interruptUnsafe()
      second.interruptUnsafe()
      const before = writes.slice()
      yield* Deferred.succeed(gate, undefined)
      const exits = yield* Fiber.awaitAll([first, second])
      expect(exits.every(Exit.isFailure)).toBe(true)
      expect(before).toEqual([{ ...stored, count: 3 }])
      expect(writes).toEqual([
        { enabled: true, count: 3 },
        { enabled: false, count: 3 },
      ])
      expect(cell.committed()).toEqual({ enabled: false, count: 3 })
      expect(cell.dirty()).toBe(false)
      expect(cell.saveFailed()).toBe(false)
    }),
  ))

test("a failed save leaves staged data private and does not replay an ambiguous write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const writes: (typeof stored)[] = []
      const cell = yield* Browser.Storage.persistent({
        cold,
        read: Effect.succeed(stored),
        write: (state) => {
          writes.push(state)
          return writes.length === 1 ? Effect.fail("ambiguous") : Effect.void
        },
      })
      yield* cell.restore
      cell.change({ enabled: false })
      expect(yield* Effect.flip(cell.save({ count: 4 }))).toBe("ambiguous")
      expect(writes).toEqual([{ count: 4, enabled: false }])
      expect(cell.current()).toEqual({ count: 2, enabled: false })
      expect(cell.committed()).toEqual(stored)
      expect(cell.dirty()).toBe(true)
      expect(cell.saveFailed()).toBe(true)
      yield* cell.save()
      expect(writes[1]).toEqual({ count: 2, enabled: false })
      expect(cell.saveFailed()).toBe(false)
    }),
  ))

test("a write defect escapes and releases the permit without publishing staged data", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let writes = 0
      const cell = yield* Browser.Storage.persistent({
        cold,
        read: Effect.succeed(stored),
        write: () => (++writes === 1 ? Effect.die("write defect") : Effect.void),
      })
      yield* cell.restore
      const exit = yield* Effect.exit(cell.save({ count: 4 }))
      expect(Exit.hasDies(exit)).toBe(true)
      expect(cell.current()).toEqual(stored)
      expect(cell.saveFailed()).toBe(true)
      expect(yield* cell.save()).toBe(true)
      expect(cell.saveFailed()).toBe(false)
    }),
  ))

test("an explicit idempotent retry resamples within the permit and honors the error filter", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const writes: (typeof stored)[] = []
      const cell = yield* Browser.Storage.persistent({
        cold,
        read: Effect.succeed(stored),
        write: (snapshot) => {
          writes.push(snapshot)
          if (writes.length === 1) return Effect.andThen(Deferred.await(gate), Effect.fail("retry"))
          if (writes.length === 3) return Effect.fail("stop")
          return Effect.void
        },
        retryIdempotentWrite: { schedule: Schedule.recurs(2), while: (error) => error === "retry" },
      })
      yield* cell.restore
      const first = yield* Effect.forkChild(cell.save({ count: 4 }), now)
      const second = yield* Effect.forkChild(Effect.flip(cell.save({ count: 5 })), now)
      cell.change({ enabled: false })
      yield* Deferred.succeed(gate, undefined)
      expect(yield* Fiber.join(first)).toBe(true)
      expect(yield* Fiber.join(second)).toBe("stop")
      expect(writes).toEqual([
        { count: 4, enabled: true },
        { count: 4, enabled: false },
        { count: 5, enabled: false },
      ])
      expect(cell.current()).toEqual({ count: 4, enabled: false })
      expect(cell.committed()).toEqual(cell.current())
      expect(cell.dirty()).toBe(false)
      expect(cell.saveFailed()).toBe(true)
    }),
  ))
