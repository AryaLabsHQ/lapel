import * as Schema from "effect/Schema"

export { schemaVersion } from "./version.ts"

export const targetNames = ["chrome", "firefox"] as const
export const TargetName = Schema.Literals(targetNames)

export const TestTargets = Schema.NonEmptyArray(TargetName).check(Schema.isUnique())
export const TestRef = Schema.Struct({
  id: Schema.String,
  layer: Schema.String,
  file: Schema.String,
  targets: Schema.optionalKey(TestTargets),
})
export type TestRef = typeof TestRef.Type

export function appliesTo(
  test: Pick<TestRef, "layer" | "targets">,
  target: typeof TargetName.Type,
) {
  return (
    (test.layer !== "chrome" || target === "chrome") &&
    (!test.targets || test.targets.includes(target))
  )
}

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
  target: typeof TargetName.Type,
) {
  const ids = new Set(nodes.map(({ id }) => id))
  for (const { id } of tests)
    if (!ids.has(id))
      throw new Diagnostic({
        code: "LAPEL_TEST_RESOURCE",
        phase: "test",
        source: "lapel.tests.ts",
        target,
        resource: id,
        message: "A test references an unreachable resource.",
        next: `Run bun lapel inspect --target ${target} --json and select a reachable nodes[].id, or restrict this registration with Test.forTargets.`,
      })
}
