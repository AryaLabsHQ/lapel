import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema } from "effect"
import { resolve } from "../../src/binding.ts"
import { storageRecord } from "../../src/chrome/record-fixture.ts"

const Preferences = Browser.Storage.record("Preferences", {
  area: "local",
  fields: { enabled: Schema.Boolean, size: Schema.NumberFromString },
})
const Versioned = Browser.Storage("text", { version: 1, schema: Schema.String })

Effect.gen(function* () {
  const { read, write, save } = yield* resolve(
    { read: Preferences.read, write: Preferences.write, save: Versioned.write },
    "worker",
  )
  const { size, enabled } = yield* read()
  if (size._tag === "Present") {
    const update: Effect.Effect<void, Browser.StorageError> = write({ size: size.value + 1 })
    yield* update
  }
  if (enabled._tag === "Present") yield* write({ enabled: !enabled.value })
  // @ts-expect-error Missing and malformed fields have no value.
  yield* write({ enabled: enabled.value })
  // @ts-expect-error A patch uses the decoded type.
  yield* write({ size: "8" })
  // @ts-expect-error An unregistered key cannot be written.
  yield* write({ enabled: true, secret: "value" })
  yield* save("fallback")
})

storageRecord(Preferences, { raw: { size: "8", enabled: null } })
// @ts-expect-error The fixture seeds only declared fields.
storageRecord(Preferences, { raw: { secret: false } })
