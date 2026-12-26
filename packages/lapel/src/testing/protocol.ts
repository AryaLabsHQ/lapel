import { Equal, Schema } from "effect"
import { validId } from "../resource.ts"

export const BrowserService = Schema.Literals([
  "background",
  "clipboard",
  "keyboard",
  "menu",
  "page",
  "popup",
  "storage",
])
export type BrowserService = typeof BrowserService.Type

const Id = Schema.String.check(Schema.makeFilter(validId))
const Text = Schema.String.check(Schema.isPattern(/\S/))
const target = { selector: Text, frame: Schema.optionalKey(Text) }
const match = { text: Text, contains: Schema.optionalKey(Schema.Boolean) }
const Version = Schema.Int.check(Schema.isGreaterThan(0))
const RecordValue = Schema.Struct({ version: Version, value: Schema.Json })

const Fields = Schema.Record(
  Schema.NonEmptyString,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
).check(Schema.isMinProperties(1))

// One request per operation. Only the driver observes actual values and checks assertions.
const steps = [
  Schema.Struct({ op: Schema.Literal("page.open"), html: Text }),
  Schema.Struct({ op: Schema.Literal("page.navigate"), html: Text }),
  Schema.Struct({ op: Schema.Literal("page.selectText"), ...target }),
  Schema.Struct({ op: Schema.Literal("page.click"), ...target }),
  Schema.Struct({ op: Schema.Literal("page.expectAttached"), ...target }),
  Schema.Struct({ op: Schema.Literal("page.expectAbsent"), ...target }),
  Schema.Struct({
    op: Schema.Literal("keyboard.press"),
    command: Id,
    keys: Schema.optionalKey(Text),
  }),
  Schema.Struct({
    op: Schema.Literal("menu.choose"),
    menu: Id,
    kind: Schema.Literals(["page", "selection", "frame"]),
    ...target,
  }),
  Schema.Struct({ op: Schema.Literal("popup.open"), popup: Id }),
  Schema.Struct({ op: Schema.Literal("popup.click"), selector: Text }),
  Schema.Struct({ op: Schema.Literal("popup.expectText"), selector: Text, ...match }),
  Schema.Struct({ op: Schema.Literal("popup.close") }),
  Schema.Struct({ op: Schema.Literal("background.terminate") }),
  Schema.Struct({ op: Schema.Literal("background.expectRunning") }),
  Schema.Struct({ op: Schema.Literal("clipboard.expectText"), ...match }),
  Schema.Struct({ op: Schema.Literal("storage.expect"), key: Id, record: RecordValue }),
  Schema.Struct({
    op: Schema.Literal("storage.expectFields"),
    key: Id,
    version: Version,
    fields: Fields,
    contains: Schema.Array(Schema.NonEmptyString).check(Schema.isUnique()),
  }).check(
    Schema.makeFilter(
      ({ fields, contains }) =>
        contains.every(
          (key) =>
            Object.hasOwn(fields, key) &&
            typeof fields[key] === "string" &&
            fields[key].trim() !== "",
        ) || "Substring comparisons require non-empty string fields",
    ),
  ),
] as const

export const BrowserStep = Schema.Union(steps)
export type BrowserStep = typeof BrowserStep.Type
export const BrowserOperation = Schema.Literals(steps.map((step) => step.fields.op.literal))
export type BrowserOperation = typeof BrowserOperation.Type

const decodeRecord = Schema.decodeUnknownOption(RecordValue, { onExcessProperty: "error" })
const isObject = Schema.is(Schema.JsonObject)

/** Compare the raw storage.local record, including its version, inside the driver. */
export function matchesStorage(
  step: Extract<BrowserStep, { op: "storage.expect" | "storage.expectFields" }>,
  raw: unknown,
): boolean {
  const record = decodeRecord(raw)
  if (record._tag === "None") return false
  if (step.op === "storage.expect") return Equal.equals(record.value, step.record)
  const { version, value } = record.value
  if (step.version !== version || !isObject(value)) return false
  return Object.entries(step.fields).every(([key, expected]) => {
    if (!Object.hasOwn(value, key)) return false
    const actual = value[key]
    return step.contains.includes(key)
      ? typeof actual === "string" && typeof expected === "string" && actual.includes(expected)
      : actual === expected
  })
}
