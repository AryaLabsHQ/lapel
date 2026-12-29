import { Effect, Equal, Stream } from "effect"
import { coalesce, type RawChanges, type StorageLimit } from "./storage-area.ts"
import {
  collectionCodec,
  recordCodec,
  type Storage,
  type StorageError,
  type StorageField,
  type StorageFields,
  type StoragePatch,
} from "./storage.ts"
import type { Fixture } from "./testing.ts"
import { FixtureError } from "./worker-fixture.ts"

type Store<F extends StorageFields> = ReturnType<typeof Storage.record<F>>
type Collection<A> = ReturnType<typeof Storage.collection<A>>
type State = Pick<Parameters<Fixture["install"]>[0], "backings">

/** One declaration's simulated keys and the subscriptions watching them. */
export interface Backing {
  readonly items: Map<string, unknown>
  readonly listeners: Set<(changes: RawChanges) => void>
  /** Why writes are refused now, or null to accept them. Until it's set, `failWrites` decides. */
  refusal?: StorageLimit | "Failed" | null
}

export const backing = (entries: readonly (readonly [string, unknown])[] = []): Backing => ({
  items: new Map(structuredClone(entries)),
  listeners: new Set(),
})

/** Write as the browser does. Undefined removes a key, and only real changes are announced. */
export function commit(
  { items, listeners }: Backing,
  updates: readonly (readonly [string, unknown])[],
) {
  const changes = new Map<string, { readonly value?: unknown }>()
  for (const [key, value] of updates) {
    if (value === undefined) {
      if (items.delete(key)) changes.set(key, {})
    } else if (!items.has(key) || !Equal.equals(items.get(key), value)) {
      items.set(key, structuredClone(value))
      changes.set(key, { value: structuredClone(value) })
    }
  }
  if (changes.size) for (const receive of listeners) receive(changes)
}

/** Coalesce and detach exactly as the browser's change stream does. */
export const follow = <A>(
  { listeners }: Backing,
  decode: (changes: RawChanges) => Effect.Effect<A>,
) =>
  coalesce((receive) => {
    listeners.add(receive)
    return () => listeners.delete(receive)
  }).pipe(Stream.mapEffect(decode))

/** A rejected browser operation is typed. A defect models an unexpected host crash. */
export const rejectWrite = <E>(
  { refusal }: Backing,
  fault: "WriteFailed" | "Defect" | undefined,
  failure: (reason: "WriteFailed", limit?: StorageLimit) => E,
) =>
  Effect.suspend(() => {
    if (refusal)
      return Effect.fail(failure("WriteFailed", refusal === "Failed" ? undefined : refusal))
    if (fault === "Defect") return Effect.die(new Error("Storage host defect"))
    return fault && refusal === undefined ? Effect.fail(failure(fault)) : Effect.void
  })

/** Refuse this store's writes from now on, or accept them again with null, whatever refused them. */
export const refuseWrites =
  (state: State) => (store: { readonly id: string }, refusal: StorageLimit | "Failed" | null) =>
    Effect.suspend(() => {
      const backing = state.backings.get(store)
      if (!backing)
        return Effect.fail(new FixtureError({ message: `No storage fixture: ${store.id}` }))
      backing.refusal = refusal
      return Effect.void
    })

/** Inspect the backing state even if the simulated browser rejects reads. */
export const readStorageRecord =
  (state: State) =>
  <F extends StorageFields>(store: Store<F>) =>
    Effect.suspend(() => {
      const items = state.backings.get(store)?.items
      return store[recordCodec].decode(items && structuredClone(Object.fromEntries(items)))
    })

/** Seed raw fields so tests can exercise missing or malformed data alongside valid preferences. */
export function storageRecord<F extends StorageFields>(
  store: Store<F>,
  options: {
    readonly raw?: Partial<Record<keyof NoInfer<F>, unknown>>
    readonly failReads?: "ReadFailed"
    readonly failWrites?: "WriteFailed" | "Defect"
  } = {},
): Fixture {
  const { encode, failure, checkKeys, decodeChanges } = store[recordCodec]
  return {
    name: store.id,
    targets: [store.read, store.write, store.remove, store.changes],
    install: (state) =>
      Effect.sync(() => {
        const records = backing(Object.entries(options.raw ?? {}))
        state.backings.set(store, records)
        state.overrides.set(store.read, () =>
          options.failReads
            ? Effect.fail(failure(options.failReads))
            : readStorageRecord(state)(store),
        )
        state.overrides.set(store.write, (patch: StoragePatch<F>) =>
          Effect.gen(function* () {
            const updates = yield* encode(patch)
            yield* rejectWrite(records, options.failWrites, failure)
            commit(records, Object.entries(updates))
          }),
        )
        state.overrides.set(store.remove, (keys: readonly (keyof F & string)[]) =>
          Effect.gen(function* () {
            const selected = yield* checkKeys(keys)
            yield* rejectWrite(records, options.failWrites, failure)
            commit(
              records,
              selected.map((key) => [key, undefined]),
            )
          }),
        )
        state.overrides.set(store.changes, follow(records, decodeChanges))
      }),
  }
}

const stored = (items: Backing["items"], key: string) =>
  items.has(key) ? { value: structuredClone(items.get(key)) } : {}

/** Every entry as the browser would decode it, even if simulated reads are rejected. */
export const readStorageCollection =
  (state: State) =>
  <A>(store: Collection<A>): Effect.Effect<ReadonlyMap<string, StorageField<A>>, StorageError> =>
    Effect.suspend(() => {
      const { decodeAll, failure } = store[collectionCodec]
      const items = state.backings.get(store)?.items
      return items
        ? decodeAll(new Map([...items.keys()].map((key) => [key, stored(items, key)])))
        : Effect.fail(failure("ReadFailed"))
    })

/** Seed raw values by collection key, without the prefix. */
export function storageCollection<A>(
  store: Collection<A>,
  options: {
    readonly raw?: Readonly<Record<string, unknown>>
    readonly failReads?: "ReadFailed"
    readonly failWrites?: "WriteFailed" | "Defect"
  } = {},
): Fixture {
  const { encode, decodeAll, failure } = store[collectionCodec]
  const { prefix } = store
  return {
    name: store.id,
    targets: [store.read, store.entries, store.write, store.remove, store.changes],
    install: (state) =>
      Effect.sync(() => {
        const entries = backing(
          Object.entries(options.raw ?? {}).map(([key, value]) => [prefix + key, value]),
        )
        state.backings.set(store, entries)
        const rejectRead = Effect.suspend(() =>
          options.failReads ? Effect.fail(failure(options.failReads)) : Effect.void,
        )
        state.overrides.set(store.read, (key: string) =>
          rejectRead.pipe(
            Effect.andThen(() =>
              decodeAll(new Map([[prefix + key, stored(entries.items, prefix + key)]])),
            ),
            // The one requested key is always present in the decoded result.
            Effect.map((found) => found.get(key) as StorageField<A>),
          ),
        )
        state.overrides.set(store.entries, () =>
          rejectRead.pipe(Effect.andThen(() => readStorageCollection(state)(store))),
        )
        state.overrides.set(store.write, (key: string, value: A) =>
          Effect.gen(function* () {
            const json = yield* encode(value)
            yield* rejectWrite(entries, options.failWrites, failure)
            commit(entries, [[prefix + key, json]])
          }),
        )
        state.overrides.set(store.remove, (keys: readonly string[]) =>
          Effect.gen(function* () {
            yield* rejectWrite(entries, options.failWrites, failure)
            commit(
              entries,
              keys.map((key) => [prefix + key, undefined]),
            )
          }),
        )
        state.overrides.set(store.changes, follow(entries, decodeAll))
      }),
  }
}
