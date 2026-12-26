import * as Schema from "effect/Schema"

export { schemaVersion } from "./version.ts"

export const targetNames = ["chrome", "firefox"] as const
export const TargetName = Schema.Literals(targetNames)

export const TestRef = Schema.Struct({
  id: Schema.String,
  layer: Schema.String,
  file: Schema.String,
})
export type TestRef = typeof TestRef.Type

export const DiagnosticFields = Schema.Struct({
  code: Schema.String,
  phase: Schema.String,
  message: Schema.String,
  next: Schema.String,
  target: Schema.optionalKey(TargetName),
  capability: Schema.optionalKey(Schema.String),
  resource: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  field: Schema.optionalKey(Schema.String),
  binding: Schema.optionalKey(Schema.String),
  expected: Schema.optionalKey(Schema.Array(Schema.String)),
  actual: Schema.optionalKey(Schema.String),
  related: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** Only construct with public metadata. Never attach a thrown cause or user content. */
export class Diagnostic extends Error {
  constructor(readonly fields: typeof DiagnosticFields.Type) {
    super(fields.message)
  }
}

export function validateResources(
  nodes: readonly { readonly id: string }[],
  tests: readonly TestRef[],
) {
  const ids = new Set(nodes.map(({ id }) => id))
  for (const { id } of tests)
    if (!ids.has(id))
      throw new Diagnostic({
        code: "LAPEL_TEST_RESOURCE",
        phase: "test",
        source: "lapel.tests.ts",
        resource: id,
        message: "A test references an unreachable resource.",
        next: "Run bun lapel inspect --json and select a reachable nodes[].id.",
      })
}
