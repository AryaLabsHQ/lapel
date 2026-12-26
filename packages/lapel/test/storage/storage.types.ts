import { Effect, Schema } from "effect"
import { Storage, type StorageError } from "../../src/chrome/storage.ts"

const Size = Storage("size", {
  version: 2,
  schema: Schema.NumberFromString,
  migrations: { 1: Schema.Number },
})

Effect.gen(function* () {
  const read = yield* Size.read
  const write = yield* Size.write
  const current: Effect.Effect<number, StorageError> = read()
  yield* write((yield* current) + 1)
  // @ts-expect-error Writes accept the decoded value.
  yield* write("16")
})

Storage("size", {
  version: 2,
  schema: Schema.NumberFromString,
  // @ts-expect-error Migrations must decode to the current type.
  migrations: { 1: Schema.String },
})
