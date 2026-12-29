import { Data, Effect, Schema } from "effect"
import * as Binding from "../binding.ts"
import { reuseRead } from "../browser/prepared.ts"
import { make, PlanError, validId } from "../resource.ts"
import { document } from "./document.ts"
import { persistent } from "./persistent.ts"
import { preferences } from "./preferences.ts"
import { preparable } from "./preparation.ts"
import {
  changesBinding,
  claimKeys,
  isStorageArea,
  keyId,
  type RawChanges,
  type StorageArea,
  type StorageLimit,
  storageAccess as access,
  storageArea,
} from "./storage-area.ts"

export type { StorageArea } from "./storage-area.ts"

const Version = Schema.Int.check(Schema.isGreaterThan(0))
const validVersion = Schema.is(Version)
const decodeRecord = Schema.decodeUnknownEffect(
  Schema.Struct({ version: Version, value: Schema.Json }),
  { onExcessProperty: "error" },
)

export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  key: Schema.String,
  reason: Schema.Literals([
    "Missing",
    "Malformed",
    "UnsupportedVersion",
    "ReadFailed",
    "WriteFailed",
    "EncodeFailed",
  ]),
  version: Schema.optionalKey(Version),
  /** Which limit a refused write hit, if the browser said so. */
  limit: Schema.optionalKey(Schema.Literals(["Space", "ItemSize", "ItemCount", "WriteRate"])),
}) {}

/** @internal */
export const storageFailure =
  (key: string) =>
  (reason: StorageError["reason"], limit?: StorageLimit): StorageError =>
    new StorageError({ key, reason, ...(limit && { limit }) })

export interface StorageOptions<A> {
  readonly schema: Schema.Codec<A, unknown>
  readonly version: number
  /** Each previous version decodes its stored JSON directly to the current type. */
  readonly migrations?: Readonly<Record<number, Schema.Codec<NoInfer<A>, unknown>>>
  /** Local by default. Sync follows a signed-in browser profile and has small quotas. */
  readonly area?: StorageArea
}

export type StorageField<A> = Data.TaggedEnum<{
  Present: { readonly value: A }
  Missing: Record<never, never>
  Malformed: Record<never, never>
}>

const Field = Data.taggedEnum<StorageField<unknown>>()

/** @internal Host-independent codec shared by browser and in-memory storage. */
export const storageCodec = Symbol("lapel/storageCodec")

/** Read migrations never write back implicitly. An explicit write stores the current version. */
export function Storage<A>(
  key: string,
  { schema, version, migrations = {}, area = "local" }: StorageOptions<A>,
) {
  const id = keyId(area, key)
  const owner = make(
    "Browser.Storage",
    id,
    Effect.gen(function* () {
      if (!validId(key) || !validVersion(version) || !isStorageArea(area)) {
        return yield* new PlanError({
          message: `Invalid storage key or version: ${key}@${version}`,
        })
      }
      for (const from of Object.keys(migrations)) {
        const previous = Number(from)
        if (!validVersion(previous) || String(previous) !== from || previous >= version) {
          return yield* new PlanError({
            message: `Invalid migration for ${key}: ${from} → ${version}`,
          })
        }
      }
      yield* claimKeys(id, area, [key])
      return { key, version }
    }),
  )
  const codec = Schema.toCodecJson(schema)
  const decode = (raw: unknown) =>
    Effect.gen(function* () {
      const record = yield* decodeRecord(raw).pipe(
        Effect.mapError(() => new StorageError({ key, reason: "Malformed" })),
      )
      const malformed = () =>
        new StorageError({ key, reason: "Malformed", version: record.version })
      if (record.version === version) {
        return yield* Schema.decodeUnknownEffect(codec)(record.value).pipe(
          Effect.mapError(malformed),
        )
      }
      const migration = migrations[record.version]
      if (!migration || record.version > version) {
        return yield* new StorageError({
          key,
          reason: "UnsupportedVersion",
          version: record.version,
        })
      }
      return yield* Schema.decodeUnknownEffect(Schema.toCodecJson(migration))(record.value).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.toType(schema))),
        Effect.mapError(malformed),
      )
    })
  const encode = (input: A) =>
    Schema.encodeEffect(codec)(input).pipe(
      Effect.mapError(() => new StorageError({ key, reason: "EncodeFailed" })),
      Effect.map((value) => ({ version, value })),
    )
  const store = storageArea(area, storageFailure(key))
  const readId = `${owner.id}/read`
  const read = Object.assign(
    Binding.define(readId, {
      owner,
      ...access,
      run: () =>
        Effect.gen(function* () {
          const items = yield* reuseRead(readId, store.get(key))
          if (!Object.hasOwn(items, key)) return yield* new StorageError({ key, reason: "Missing" })
          return yield* decode(items[key])
        }),
    }),
    preparable(readId, { read: { id: readId, area, keys: [key] } }),
  )
  const write = Binding.define(`${owner.id}/write`, {
    owner,
    ...access,
    run: (input: A) => Effect.flatMap(encode(input), (record) => store.set({ [key]: record })),
  })
  const remove = Binding.define(`${owner.id}/remove`, {
    owner,
    ...access,
    run: () => store.remove([key]),
  })
  const decodeChange = (raw: RawChanges): Effect.Effect<StorageField<A>> => {
    const change = raw.get(key)
    if (!change || !("value" in change)) return Effect.succeed(Field.Missing())
    return Effect.match(decode(change.value), {
      onFailure: () => Field.Malformed(),
      onSuccess: (value) => ({ _tag: "Present", value }),
    })
  }
  const changes = changesBinding(owner, area, (name) => name === key, decodeChange)
  return Object.assign(owner, {
    area,
    read,
    write,
    remove,
    changes,
    [storageCodec]: { key, version, encode, decode, decodeChange },
  })
}

Storage.persistent = persistent
Storage.preferences = preferences
Storage.document = document

export type StorageFields = Readonly<Record<string, Schema.Codec<unknown, unknown>>>

export interface StorageRecordOptions<F extends StorageFields> {
  readonly area: StorageArea
  readonly fields: F
}

export type StorageSnapshot<F extends StorageFields> = {
  readonly [K in keyof F]: StorageField<F[K]["Type"]>
}

export type StoragePatch<F extends StorageFields> = {
  readonly [K in keyof F]?: F[K]["Type"]
}

/** Only the fields that changed. A removed key is Missing. */
export type StorageChanges<F extends StorageFields> = Partial<StorageSnapshot<F>>

/** @internal Reuse the browser's field codecs in simulated hosts. */
export const recordCodec = Symbol("lapel/recordCodec")

const strict = { onExcessProperty: "error" } as const
const isJson = Schema.is(Schema.Json)

function dictionary(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function decodeField<A>(
  schema: Schema.Codec<A, unknown>,
  change: { readonly value?: unknown } | undefined,
): Effect.Effect<StorageField<A>> {
  if (!change || !("value" in change)) return Effect.succeed(Field.Missing())
  if (!isJson(change.value)) return Effect.succeed(Field.Malformed())
  return Effect.match(Schema.decodeUnknownEffect(schema, strict)(change.value), {
    onFailure: () => Field.Malformed(),
    onSuccess: (value) => ({ _tag: "Present", value }),
  })
}

const own = (items: Record<string, unknown>, key: string) =>
  Object.hasOwn(items, key) ? { value: items[key] } : undefined

/** Access existing keys directly. A read never repairs or defaults the stored values. */
Storage.record = function record<const F extends StorageFields>(
  name: string,
  { area, fields }: StorageRecordOptions<F>,
) {
  const codecs = new Map(dictionary(fields) ? Object.entries(fields) : [])
  const keys = Object.freeze([...codecs.keys()].sort())
  const validFields = keys.length > 0 && keys.length === Reflect.ownKeys(fields).length
  const owner = make(
    "Browser.Storage.record",
    `StorageRecord/${name}`,
    Effect.gen(function* () {
      if (!validId(name) || !isStorageArea(area) || !validFields) {
        return yield* new PlanError({ message: `Invalid storage record: ${name}` })
      }
      for (const [key, schema] of codecs) {
        if (!validId(key) || !Schema.isSchema(schema)) {
          return yield* new PlanError({ message: `Invalid storage field in ${name}: ${key}` })
        }
        // Raw and versioned declarations share the same physical key space.
        yield* make("Browser.Storage.field", keyId(area, key), Effect.void)
      }
      yield* claimKeys(`StorageRecord/${name}`, area, keys)
      return { area, keys }
    }),
  )
  const failure = storageFailure(name)
  const decode = (items: unknown) =>
    Effect.gen(function* () {
      if (!dictionary(items)) return yield* failure("ReadFailed")
      const result: [string, StorageField<unknown>][] = []
      for (const [key, schema] of codecs)
        result.push([key, yield* decodeField(schema, own(items, key))])
      // Every declared field is decoded with its own schema, including missing keys.
      return Object.fromEntries(result) as StorageSnapshot<F>
    })
  const decodeChanges = (raw: RawChanges) =>
    Effect.gen(function* () {
      const result: [string, StorageField<unknown>][] = []
      for (const [key, change] of raw) {
        const schema = codecs.get(key)
        if (schema) result.push([key, yield* decodeField(schema, change)])
      }
      return Object.fromEntries(result) as StorageChanges<F>
    })
  const encode = (patch: StoragePatch<F>) =>
    Effect.gen(function* () {
      if (!dictionary(patch)) return yield* failure("EncodeFailed")
      const entries: [string, Schema.Json][] = []
      for (const key of Reflect.ownKeys(patch)) {
        const schema = typeof key === "string" && codecs.get(key)
        const property = Object.getOwnPropertyDescriptor(patch, key)
        if (!schema || !property?.enumerable || !("value" in property))
          return yield* failure("EncodeFailed")
        const serialize = Schema.encodeUnknownEffect(schema, strict)
        const value = yield* serialize(property.value).pipe(
          Effect.mapError(() => failure("EncodeFailed")),
        )
        if (!isJson(value)) return yield* failure("EncodeFailed")
        entries.push([key, value])
      }
      if (!entries.length) return yield* failure("EncodeFailed")
      return Object.fromEntries(entries)
    })

  const store = storageArea(area, failure)
  const readId = `${owner.id}/read`
  const read = Object.assign(
    Binding.define(readId, {
      owner,
      ...access,
      run: () => Effect.flatMap(reuseRead(readId, store.get([...keys])), decode),
    }),
    preparable(readId, { read: { id: readId, area, keys } }),
  )
  const write = Binding.define(`${owner.id}/write`, {
    owner,
    ...access,
    run: (patch: StoragePatch<F>) => Effect.flatMap(encode(patch), store.set),
  })
  const checkKeys = (selected: readonly (keyof F & string)[]) =>
    selected.every((key) => codecs.has(key))
      ? Effect.succeed([...selected])
      : Effect.fail(failure("EncodeFailed"))
  const remove = Binding.define(`${owner.id}/remove`, {
    owner,
    ...access,
    run: (selected: readonly (keyof F & string)[]) =>
      Effect.flatMap(checkKeys(selected), store.remove),
  })
  const changes = changesBinding(owner, area, (key) => codecs.has(key), decodeChanges)
  return Object.assign(owner, {
    area,
    keys,
    read,
    write,
    remove,
    changes,
    [recordCodec]: { name, fields, decode, encode, failure, checkKeys, decodeChanges },
  })
}

export interface StorageCollectionOptions<A> {
  readonly area: StorageArea
  /** Every key that starts with this text belongs to the collection. */
  readonly prefix: string
  readonly schema: Schema.Codec<A, unknown>
}

/** @internal Reuse the browser's value codec in simulated hosts. */
export const collectionCodec = Symbol("lapel/collectionCodec")

/** Store one value per key chosen at run time, such as a page address. */
Storage.collection = function collection<A>(
  name: string,
  { area, prefix, schema }: StorageCollectionOptions<A>,
) {
  const owner = make(
    "Browser.Storage.collection",
    `StorageCollection/${name}`,
    Effect.gen(function* () {
      if (
        !validId(name) ||
        !isStorageArea(area) ||
        typeof prefix !== "string" ||
        !prefix ||
        !Schema.isSchema(schema)
      )
        return yield* new PlanError({ message: `Invalid storage collection: ${name}` })
      yield* claimKeys(`StorageCollection/${name}`, area, [prefix], true)
      return { area, prefix }
    }),
  )
  // Collection keys can hold addresses, so errors name only the declaration.
  const failure = storageFailure(name)
  const store = storageArea(area, failure)
  const decodeAll = (raw: RawChanges) =>
    Effect.gen(function* () {
      const result = new Map<string, StorageField<A>>()
      for (const [key, change] of raw)
        if (key.startsWith(prefix))
          result.set(key.slice(prefix.length), yield* decodeField(schema, change))
      return result as ReadonlyMap<string, StorageField<A>>
    })
  const encode = (value: A) =>
    Schema.encodeUnknownEffect(
      schema,
      strict,
    )(value).pipe(
      Effect.mapError(() => failure("EncodeFailed")),
      Effect.flatMap((json) =>
        isJson(json) ? Effect.succeed(json) : Effect.fail(failure("EncodeFailed")),
      ),
    )
  const read = Binding.define(`${owner.id}/read`, {
    owner,
    ...access,
    run: (key: string) =>
      Effect.flatMap(store.get(prefix + key), (items) =>
        decodeField(schema, own(items, prefix + key)),
      ),
  })
  /** Read the whole area once. Prefer read for a known key. */
  const entries = Binding.define(`${owner.id}/entries`, {
    owner,
    ...access,
    run: () =>
      Effect.flatMap(store.get(null), (items) =>
        decodeAll(new Map(Object.entries(items).map(([key, value]) => [key, { value }]))),
      ),
  })
  const write = Binding.define(`${owner.id}/write`, {
    owner,
    ...access,
    run: (key: string, value: A) =>
      Effect.flatMap(encode(value), (json) => store.set({ [prefix + key]: json })),
  })
  const remove = Binding.define(`${owner.id}/remove`, {
    owner,
    ...access,
    run: (keys: readonly string[]) => store.remove(keys.map((key) => prefix + key)),
  })
  const changes = changesBinding(owner, area, (key) => key.startsWith(prefix), decodeAll)
  return Object.assign(owner, {
    area,
    prefix,
    read,
    entries,
    write,
    remove,
    changes,
    [collectionCodec]: { encode, decodeAll, failure },
  })
}
