import { Effect, Schema } from "effect"
import { ScenarioError } from "./browser.ts"
import { ServiceRoute } from "./fixture-protocol.ts"
import { type BrowserStep, Installation } from "./protocol.ts"

/** Request the installed extension's isolated HTTP services, worker faults and worker clock. */
export { Clock, type Fault, Faults, Network } from "./browser.ts"

/** A synthetic, installed document suitable for page.open or page.navigate. */
export type Page = Installed<Extract<BrowserStep, { op: "page.open" }>>
type Installed<S> = S extends unknown ? Omit<S, "op" | "url"> & { readonly url: string } : never
export type Service = typeof ServiceRoute.Type

const part = Schema.Struct({
  origins: Schema.optionalKey(Installation.fields.origins),
  previous: Installation.fields.previous,
  storage: Schema.optionalKey(
    Schema.Record(Schema.NonEmptyString, Schema.Json).check(Schema.isMinProperties(1)),
  ),
  services: Schema.optionalKey(Schema.Array(ServiceRoute)),
})

/** Reusable setup data. Only origins and the optional previous digest enter discovery. */
export type Part = typeof part.Type

interface Setup {
  readonly extension?: { installPrevious(): Effect.Effect<void, ScenarioError> }
  readonly network?: { service(input: Service): Effect.Effect<void, ScenarioError> }
  readonly storage?: { seed(values: Schema.JsonObject): Effect.Effect<void, ScenarioError> }
}

const decodeParts = Schema.decodeUnknownOption(Schema.Array(part), { onExcessProperty: "error" })

/**
 * Combine independent offline setup fragments. Duplicate storage keys, service routes
 * and previous packages are ambiguous. Use network.service during a run for changes.
 */
export function compose(...parts: readonly Part[]) {
  const decoded = decodeParts(parts)
  if (decoded._tag === "None") throw new Error("Invalid offline fixture composition")
  const origins = [...new Set(decoded.value.flatMap((part) => part.origins ?? []))]
  const packages = decoded.value.flatMap((part) => (part.previous ? [part.previous] : []))
  const previous = packages[0]
  const installation: Installation = { network: "offline", origins, ...(previous && { previous }) }
  const values = decoded.value.flatMap((part) => Object.entries(part.storage ?? {}))
  const services = decoded.value.flatMap((part) => part.services ?? [])
  const seen = new Set<string>()
  if (packages.length > 1 || new Set(values.map(([key]) => key)).size !== values.length)
    throw new Error("Invalid offline fixture composition")
  for (const route of services) {
    const url = new URL(route.url)
    const key = `${route.method} ${url.href}`
    if (!origins.includes(url.origin) || seen.has(key)) throw new Error("Invalid offline service")
    seen.add(key)
  }
  return {
    installation,
    /** Run once at scenario start. The caller controls upgrade and document timing. */
    setup: ({ extension, network, storage }: Setup) =>
      Effect.gen(function* () {
        if (previous && !extension)
          return yield* new ScenarioError({
            operation: "extension.installPrevious",
            reason: "InvalidStep",
          })
        if (services.length && !network)
          return yield* new ScenarioError({ operation: "fixture.service", reason: "InvalidStep" })
        if (values.length && !storage)
          return yield* new ScenarioError({ operation: "storage.seed", reason: "InvalidStep" })
        if (previous && extension) yield* extension.installPrevious()
        if (network) for (const route of services) yield* network.service(route)
        if (values.length && storage) yield* storage.seed(Object.fromEntries(values))
      }),
  }
}
