import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema, type Scope } from "effect"
import { TestClock } from "effect/testing"
import { type Backing, commit, follow } from "../../src/chrome/record-fixture.ts"
import { recordCodec } from "../../src/chrome/storage.ts"

/** A record whose values are text, so a test reads like what the user typed. */
export const Saved = Browser.Storage.record("Saved", {
  area: "local",
  fields: { note: Schema.String, size: Schema.NumberFromString },
})
export type Patch = Browser.StoragePatch<{
  note: typeof Schema.String
  size: typeof Schema.NumberFromString
}>
type Snapshot = Browser.StorageSnapshot<{
  note: typeof Schema.String
  size: typeof Schema.NumberFromString
}>
const { encode, decode, decodeChanges, failure } = Saved[recordCodec]

/** Let every fiber run until it waits for time or for the test. */
export const settle = Effect.forEach(Array.from({ length: 60 }), () => Effect.yieldNow, {
  discard: true,
})

export const run = <E>(effect: Effect.Effect<void, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())))

export const after = (time: Parameters<typeof TestClock.adjust>[0]) =>
  settle.pipe(Effect.andThen(TestClock.adjust(time)), Effect.andThen(settle))

type Hook = Effect.Effect<void, Browser.StorageError>

/** One page's storage calls. Hooks run around the moment the browser applies a call. */
export function storageHost(shared: Backing) {
  const host = {
    reads: 0,
    writes: [] as Record<string, unknown>[],
    beforeRead: Effect.void as Hook,
    afterRead: Effect.void as Hook,
    beforeWrite: Effect.void as Hook,
    afterWrite: Effect.void as Hook,
    read: () =>
      Effect.gen(function* () {
        host.reads++
        yield* Effect.suspend(() => host.beforeRead)
        const found: Snapshot = yield* decode(structuredClone(Object.fromEntries(shared.items)))
        yield* Effect.suspend(() => host.afterRead)
        return found
      }),
    write: (patch: Patch) =>
      Effect.gen(function* () {
        const items = yield* encode(patch)
        host.writes.push(items)
        const { beforeWrite, afterWrite } = host
        yield* beforeWrite
        commit(shared, Object.entries(items))
        yield* afterWrite
      }),
  }
  const overrides = new Map<object, unknown>([
    [Saved.read, host.read],
    [Saved.write, host.write],
    [Saved.changes, follow(shared, decodeChanges)],
  ])
  return { host, overrides }
}

export const refused = Effect.fail(failure("WriteFailed"))
export const unreadable = Effect.fail(failure("ReadFailed"))
