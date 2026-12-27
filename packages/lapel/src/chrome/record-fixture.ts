import { Effect } from "effect"
import { recordCodec, type Storage, type StorageFields, type StoragePatch } from "./storage.ts"
import type { Fixture } from "./testing.ts"

type Store<F extends StorageFields> = ReturnType<typeof Storage.record<F>>
type Records = Pick<Parameters<Fixture["install"]>[0], "records">

/** Inspect the backing state even if the simulated browser rejects reads. */
export const readStorageRecord =
  (state: Records) =>
  <F extends StorageFields>(store: Store<F>) =>
    Effect.suspend(() => store[recordCodec].decode(structuredClone(state.records.get(store))))

/** Seed raw fields so tests can exercise missing or malformed data alongside valid preferences. */
export function storageRecord<F extends StorageFields>(
  store: Store<F>,
  options: {
    readonly raw?: Partial<Record<keyof NoInfer<F>, unknown>>
    readonly failReads?: "ReadFailed"
    readonly failWrites?: "WriteFailed" | "Defect"
  } = {},
): Fixture {
  const { encode, failure } = store[recordCodec]
  return {
    name: store.id,
    targets: [store.read, store.write],
    install: (state) =>
      Effect.sync(() => {
        const items = structuredClone({ ...options.raw })
        state.records.set(store, items)
        state.overrides.set(store.read, () =>
          options.failReads
            ? Effect.fail(failure(options.failReads))
            : readStorageRecord(state)(store),
        )
        state.overrides.set(store.write, (patch: StoragePatch<F>) =>
          Effect.gen(function* () {
            const updates = yield* encode(patch)
            if (options.failWrites === "Defect")
              return yield* Effect.die(new Error("Storage host defect"))
            if (options.failWrites) return yield* failure(options.failWrites)
            Object.assign(items, structuredClone(updates))
          }),
        )
      }),
  }
}
