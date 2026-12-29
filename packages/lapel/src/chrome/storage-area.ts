import { Effect, Queue, Stream } from "effect"
import * as Binding from "../binding.ts"
import { api } from "../browser/platform.ts"
import { dropReads } from "../browser/prepared.ts"
import { PlanError, Registry, type Resource } from "../resource.ts"

export type StorageArea = "local" | "sync"

export const isStorageArea = (value: unknown): value is StorageArea =>
  value === "local" || value === "sync"

export const storageHosts = ["content", "popup", "newtab", "worker"] as const
type StorageHost = (typeof storageHosts)[number]

export const storageAccess = { permissions: ["storage"], hosts: storageHosts } as const

/** The two areas have separate physical keys. Local ids predate the sync area. */
export const keyId = (area: StorageArea, key: string) =>
  `${area === "sync" ? "SyncStorage" : "Storage"}/${key}`

/** Exact duplicates share a resource id. A prefix also has to exclude every longer key. */
export const claimKeys = (
  owner: string,
  area: StorageArea,
  keys: readonly string[],
  prefix = false,
) =>
  Registry.use((graph) =>
    Effect.gen(function* () {
      for (const key of keys) {
        const taken = graph.storage.find(
          (claim) =>
            claim.area === area &&
            ((claim.prefix && key.startsWith(claim.key)) || (prefix && claim.key.startsWith(key))),
        )
        if (taken)
          return yield* new PlanError({
            message: `${owner} and ${taken.owner} can write the same ${area} storage keys`,
            details: { code: "LAPEL_STORAGE_KEYS", resource: owner, related: [taken.owner] },
          })
      }
      for (const key of keys) graph.storage.push({ owner, area, key, prefix })
    }),
  )

export type StorageLimit = "Space" | "ItemSize" | "ItemCount" | "WriteRate"

/** The limit a browser's own message describes, if it's one we know. */
export function storageLimit(error: unknown): StorageLimit | undefined {
  const text = error instanceof Error ? error.message : ""
  // Chrome names its constants, QUOTA_BYTES in older versions and Resource::kQuotaBytes in newer
  // ones. Firefox reports every sync limit with the same words, so only its local one is known.
  const bytes = /\b(?:kQuotaBytes|QUOTA_BYTES)(PerItem|_PER_ITEM)? quota exceeded/.exec(text)
  if (bytes) return bytes[1] ? "ItemSize" : "Space"
  if (/\b(?:kMaxItems|MAX_ITEMS) quota exceeded/.test(text)) return "ItemCount"
  if (/\bexceeds the MAX_WRITE_OPERATIONS_PER_(?:MINUTE|HOUR) quota/.test(text)) return "WriteRate"
  if (/^QuotaExceededError: storage\.local /.test(text)) return "Space"
}

/** Browser calls for one area. The caller names the failure without the browser's own text. */
export function storageArea<E>(
  area: StorageArea,
  failure: (reason: "ReadFailed" | "WriteFailed", limit?: StorageLimit) => E,
) {
  const write = (run: () => Promise<void>) =>
    Effect.tryPromise({
      try: run,
      catch: (error) => failure("WriteFailed", storageLimit(error)),
    })
  return {
    get: (keys: string | string[] | null) =>
      Effect.tryPromise({
        try: () => api().storage[area].get(keys),
        catch: () => failure("ReadFailed"),
      }),
    set: (items: Record<string, unknown>) =>
      write(() => {
        dropReads(area, Object.keys(items))
        return api().storage[area].set(items)
      }),
    remove: (keys: string[]) =>
      keys.length
        ? write(() => {
            dropReads(area, keys)
            return api().storage[area].remove(keys)
          })
        : Effect.void,
  }
}

/** A removed key has no new value. */
export type RawChanges = ReadonlyMap<string, { readonly value?: unknown }>

type ChangeListener = (
  changes: Readonly<Record<string, { readonly newValue?: unknown }>>,
  area: string,
) => void

/**
 * Hold only the latest value of each key while a subscriber is busy, so a burst of
 * writes can neither grow the buffer nor drop the final state of an unrelated key.
 */
export function coalesce(
  attach: (receive: (changes: RawChanges) => void) => () => void,
): Stream.Stream<RawChanges> {
  return Stream.suspend(() => {
    let pending = new Map<string, { readonly value?: unknown }>()
    return Stream.callback<void>(
      (queue) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            attach((changes) => {
              for (const [key, change] of changes) pending.set(key, change)
              Queue.offerUnsafe(queue, undefined)
            }),
          ),
          (detach) => Effect.sync(detach),
        ),
      { bufferSize: 1, strategy: "sliding" },
    ).pipe(
      Stream.map(() => {
        const latest = pending
        pending = new Map()
        return latest
      }),
      Stream.filter((latest) => latest.size > 0),
    )
  })
}

const areaChanges = (area: StorageArea, owns: (key: string) => boolean) =>
  coalesce((receive) => {
    const { onChanged } = api().storage
    const listener: ChangeListener = (changes, changed) => {
      if (changed !== area) return
      const relevant = Object.entries(changes)
        .filter(([key]) => owns(key))
        .map(
          ([key, change]) =>
            [key, change.newValue === undefined ? {} : { value: change.newValue }] as const,
        )
      if (relevant.length) receive(new Map(relevant))
    }
    onChanged.addListener(listener)
    return () => {
      try {
        onChanged.removeListener(listener)
      } catch {
        // An invalidated extension has already dropped its listeners.
      }
    }
  })

/** Listen only while the stream runs. Closing its scope removes the listener. */
export const changesBinding = <A>(
  owner: Resource<unknown>,
  area: StorageArea,
  owns: (key: string) => boolean,
  decode: (changes: RawChanges) => Effect.Effect<A>,
): Binding.Handle<StorageHost, Stream.Stream<A>> => {
  const stream = areaChanges(area, owns).pipe(Stream.mapEffect(decode))
  return Binding.handle<StorageHost, Stream.Stream<A>>(() => ({
    id: `${owner.id}/changes`,
    owner,
    ...storageAccess,
    get: () => stream,
  }))
}
