import { Effect, Schema } from "effect"
import * as Binding from "../binding.ts"
import { make, PlanError, validId } from "../resource.ts"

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

/** Read migrations never write back implicitly. An explicit write stores the current version. */
export const Storage = <A>(
  key: string,
  { schema, version, migrations = {} }: StorageOptions<A>,
) => {
  const owner = make(
    "Chrome.Storage",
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
  const read = Binding.define(`${owner.id}/read`, {
    owner,
    permissions: ["storage"],
    hosts: ["content", "popup"],
    run: () =>
      Effect.gen(function* () {
        const items = yield* Effect.tryPromise({
          try: () => chrome.storage.local.get(key),
          catch: () => new StorageError({ key, reason: "ReadFailed" }),
        })
        if (!Object.hasOwn(items, key)) return yield* new StorageError({ key, reason: "Missing" })
        const record = yield* decodeRecord(items[key]).pipe(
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
      }),
  })
  const write = Binding.define(`${owner.id}/write`, {
    owner,
    permissions: ["storage"],
    hosts: ["content", "popup"],
    run: (input: A) =>
      Effect.gen(function* () {
        const value = yield* Schema.encodeEffect(codec)(input).pipe(
          Effect.mapError(() => new StorageError({ key, reason: "EncodeFailed" })),
        )
        yield* Effect.tryPromise({
          try: () => chrome.storage.local.set({ [key]: { version, value } }),
          catch: () => new StorageError({ key, reason: "WriteFailed" }),
        })
      }),
  })
  return Object.assign(owner, { read, write })
}
