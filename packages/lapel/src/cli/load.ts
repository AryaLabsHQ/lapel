import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Schema } from "effect"
import { CliError } from "effect/cli"
import { at, type Definition } from "../extension.ts"

const isDefinition = Schema.is(
  Schema.Struct({
    id: Schema.String,
    source: Schema.optionalKey(Schema.String),
    metadata: Schema.Struct({ name: Schema.String, version: Schema.String }),
    roots: Schema.declare((value): value is Definition["roots"] => Effect.isEffect(value)),
  }),
)

export function load(path: string) {
  return Effect.tryPromise({
    try: async () => {
      const url = pathToFileURL(resolve(path)).href
      const { default: extension } = await import(url)
      if (!isDefinition(extension)) throw new Error("Expected a default export from Extension.make")
      return extension.source === undefined ? at(extension, url) : extension
    },
    catch: (cause) =>
      new CliError.UserError({ cause, userMessage: `Cannot load ${path}. ${cause}` }),
  })
}
