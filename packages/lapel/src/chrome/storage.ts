import { Data, Effect, Schema } from "effect"
import * as Binding from "../binding.ts"
import { api } from "../browser/platform.ts"
import { make, PlanError, validId } from "../resource.ts"
import { persistent } from "./persistent.ts"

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
}) {}

export interface StorageOptions<A> {
  readonly schema: Schema.Codec<A, unknown>
  readonly version: number
  /** Each previous version decodes its stored JSON directly to the current type. */
  readonly migrations?: Readonly<Record<number, Schema.Codec<NoInfer<A>, unknown>>>
}

/** @internal Host-independent codec shared by browser and in-memory storage. */
export const storageCodec = Symbol("lapel/storageCodec")

const access = {
  permissions: ["storage"],
  hosts: ["content", "popup", "worker"],
} as const

/** Read migrations never write back implicitly. An explicit write stores the current version. */
export function Storage<A>(key: string, { schema, version, migrations = {} }: StorageOptions<A>) {
  const owner = make(
    "Browser.Storage",
    `Storage/${key}`,
    Effect.gen(function* () {
      if (!validId(key) || !validVersion(version)) {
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
  const read = Binding.define(`${owner.id}/read`, {
    owner,
    ...access,
    run: () =>
      Effect.gen(function* () {
        const items = yield* Effect.tryPromise({
          try: () => api().storage.local.get(key),
          catch: () => new StorageError({ key, reason: "ReadFailed" }),
        })
        if (!Object.hasOwn(items, key)) return yield* new StorageError({ key, reason: "Missing" })
        return yield* decode(items[key])
      }),
  })
  const write = Binding.define(`${owner.id}/write`, {
    owner,
    ...access,
    run: (input: A) =>
      Effect.gen(function* () {
        const record = yield* encode(input)
        yield* Effect.tryPromise({
          try: () => api().storage.local.set({ [key]: record }),
          catch: () => new StorageError({ key, reason: "WriteFailed" }),
        })
      }),
  })
  return Object.assign(owner, { read, write, [storageCodec]: { key, version, encode, decode } })
}

Storage.persistent = persistent

export type StorageFields = Readonly<Record<string, Schema.Codec<unknown, unknown>>>

export interface StorageRecordOptions<F extends StorageFields> {
  readonly area: "local"
  readonly fields: F
}

export type StorageField<A> = Data.TaggedEnum<{
  Present: { readonly value: A }
  Missing: Record<never, never>
  Malformed: Record<never, never>
}>

const Field = Data.taggedEnum<StorageField<unknown>>()

export type StorageSnapshot<F extends StorageFields> = {
  readonly [K in keyof F]: StorageField<F[K]["Type"]>
}

export type StoragePatch<F extends StorageFields> = {
  readonly [K in keyof F]?: F[K]["Type"]
}

/** @internal Reuse the browser's field codecs in simulated hosts. */
export const recordCodec = Symbol("lapel/recordCodec")

const strict = { onExcessProperty: "error" } as const
const isJson = Schema.is(Schema.Json)

function dictionary(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Access existing local keys directly. A read never repairs or defaults the stored values. */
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
      if (!validId(name) || area !== "local" || !validFields) {
        return yield* new PlanError({ message: `Invalid local storage record: ${name}` })
      }
      for (const [key, schema] of codecs) {
        if (!validId(key) || !Schema.isSchema(schema)) {
          return yield* new PlanError({ message: `Invalid storage field in ${name}: ${key}` })
        }
        // Raw and versioned declarations share the same physical key space.
        yield* make("Browser.Storage.field", `Storage/${key}`, Effect.void)
      }
      return { area, keys }
    }),
  )
  const failure = (reason: StorageError["reason"]) => new StorageError({ key: name, reason })
  const decode = (items: unknown) =>
    Effect.gen(function* () {
      if (!dictionary(items)) return yield* failure("ReadFailed")
      const result: [string, StorageField<unknown>][] = []
      for (const [key, schema] of codecs) {
        if (!Object.hasOwn(items, key)) {
          result.push([key, Field.Missing()])
          continue
        }
        const raw = items[key]
        if (!isJson(raw)) {
          result.push([key, Field.Malformed()])
          continue
        }
        const parse = Schema.decodeUnknownEffect(schema, strict)
        const field = yield* Effect.match(parse(raw), {
          onFailure: () => Field.Malformed(),
          onSuccess: (value) => Field.Present({ value }),
        })
        result.push([key, field])
      }
      // Every declared field is decoded with its own schema, including missing keys.
      return Object.fromEntries(result) as StorageSnapshot<F>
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

  const read = Binding.define(`${owner.id}/read`, {
    owner,
    ...access,
    run: () =>
      Effect.tryPromise({
        try: () => api().storage.local.get([...keys]),
        catch: () => failure("ReadFailed"),
      }).pipe(Effect.flatMap(decode)),
  })
  const write = Binding.define(`${owner.id}/write`, {
    owner,
    ...access,
    run: (patch: StoragePatch<F>) =>
      Effect.gen(function* () {
        const updates = yield* encode(patch)
        yield* Effect.tryPromise({
          try: () => api().storage.local.set(updates),
          catch: () => failure("WriteFailed"),
        })
      }),
  })
  return Object.assign(owner, {
    area,
    keys,
    read,
    write,
    [recordCodec]: { decode, encode, failure },
  })
}
