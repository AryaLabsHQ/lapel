import * as Schema from "effect/Schema"
import { targetNames } from "../target.ts"

export { schemaVersion } from "./version.ts"

export const firefoxNativeSetup =
  "Use Firefox 153+ in an offline Linux Docker container with --network none, Xvfb, xauth, xdotool, xclip and LAPEL_FIREFOX_NATIVE=1. See docs/browser-tests.md."

export const TargetName = Schema.Literals(targetNames)

export const TestTargets = Schema.NonEmptyArray(TargetName).check(Schema.isUnique())
export const TestRef = Schema.Struct({
  id: Schema.String,
  layer: Schema.String,
  file: Schema.String,
  targets: Schema.optionalKey(TestTargets),
  name: Schema.optionalKey(Schema.String),
  uses: Schema.optionalKey(Schema.Array(Schema.String)),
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
  status: Schema.optionalKey(Schema.Literal("blocked")),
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

export const safariSetup =
  "Use a fresh macOS guest with Safari 27+ closed and Remote Automation enabled. Finish any other WebDriver session. If Safari reopened at login, save your work and quit Safari yourself before retrying. See docs/dev.md#safari."

export function validateResources(
  nodes: readonly { readonly id: string; readonly type: string }[],
  tests: readonly TestRef[],
  target: typeof TargetName.Type,
) {
  const types = new Map(nodes.map(({ id, type }) => [id, type]))
  for (const { id, layer, uses } of tests) {
    const type = types.get(id)
    if (!type)
      throw new Diagnostic({
        code: "LAPEL_TEST_RESOURCE",
        phase: "test",
        source: "lapel.tests.ts",
        target,
        resource: id,
        message: "A test references an unreachable resource.",
        next: `Run bun lapel inspect --target ${target} --json and select a reachable nodes[].id, or restrict this registration with Test.forTargets.`,
      })
    if (layer !== "browser") continue
    const service =
      type === "Browser.Command"
        ? "keyboard"
        : type === "Browser.ContextMenu"
          ? "menu"
          : type === "Browser.Popup"
            ? "popup"
            : null
    if (!service || !uses?.includes(service))
      throw new Diagnostic({
        code: "LAPEL_TEST_TRIGGER",
        target,
        phase: "test",
        source: "lapel.tests.ts",
        resource: id,
        message: "A browser scenario must declare the service for its target trigger.",
        next: "Register a command with Keyboard, context menu with Menu or panel with Popup.",
      })
  }
}
