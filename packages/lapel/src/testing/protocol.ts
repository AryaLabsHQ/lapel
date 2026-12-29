import { Equal, Schema } from "effect"
import { validId } from "../resource.ts"
import { ActionId, Control, PageControl } from "./controls.ts"
import { faultSteps } from "./fault-protocol.ts"
import {
  fixturePageFields,
  fixtureResponse,
  fixtureSteps,
  fixtureUrl,
  isPlainPage,
} from "./fixture-protocol.ts"

export { ControlKind } from "./controls.ts"

export const BrowserService = Schema.Literals([
  "background",
  "clipboard",
  "clock",
  "extension",
  "fault",
  "fixture",
  "keyboard",
  "menu",
  "newTab",
  "page",
  "popup",
  "storage",
])
export type BrowserService = typeof BrowserService.Type

const Id = Schema.String.check(Schema.makeFilter(validId))
export const Covers = Schema.Array(Schema.Union([Id, ActionId])).check(Schema.isUnique())

const Origin = Schema.String.check(
  Schema.makeFilter((value) => fixtureUrl(value)?.origin === value),
)
export const Installation = Schema.Struct({
  network: Schema.Literal("offline"),
  origins: Schema.Array(Origin).check(Schema.isUnique()),
  previous: Schema.optionalKey(
    Schema.Struct({ sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)) }),
  ),
})
export type Installation = typeof Installation.Type

const Text = Schema.String.check(Schema.isPattern(/\S/))
const target = { selector: Text, frame: Schema.optionalKey(Text) }
const match = { text: Text, contains: Schema.optionalKey(Schema.Boolean) }
const Version = Schema.Int.check(Schema.isGreaterThan(0))
const RecordValue = Schema.Struct({ version: Version, value: Schema.Json })
const Token = Schema.Int.check(Schema.isGreaterThan(0))
const Index = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
// Local is the default and stays off the wire.
const area = { area: Schema.optionalKey(Schema.Literal("sync")) }
const tab = { token: Token }
const element = { ...tab, selector: Text }
const rpc = { action: ActionId, payload: Schema.Json }
// Forbid the other field even when a decoder strips unknown properties.
const success = { ...rpc, success: Schema.Json, error: Schema.optionalKey(Schema.Never) }
const failure = { ...rpc, error: Schema.Json, success: Schema.optionalKey(Schema.Never) }
const Page = Schema.Struct({
  html: Text,
  url: Schema.optionalKey(Schema.String),
  ...fixturePageFields,
  responses: Schema.optionalKey(Schema.Array(fixtureResponse)),
})

function validRoutes(input: typeof Page.Type) {
  if (input.url === undefined) return input.responses === undefined && isPlainPage(input)
  const document = fixtureUrl(input.url)
  if (!document || (input.decoy && new URL(input.decoy.url).href === document.href)) return false
  const seen = new Set([document.href])
  for (const response of input.responses ?? []) {
    const route = fixtureUrl(response.url)
    if (!route || route.origin !== document.origin || seen.has(route.href)) return false
    seen.add(route.href)
  }
  return true
}

const Fields = Schema.Record(
  Schema.NonEmptyString,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
).check(Schema.isMinProperties(1))

// One request per operation. Only the driver observes actual values and checks assertions.
const steps = [
  ...fixtureSteps,
  ...faultSteps,
  Schema.Struct({ op: Schema.Literal("extension.installPrevious") }),
  Schema.Struct({ op: Schema.Literal("extension.upgrade") }),
  Schema.Struct({ op: Schema.Literal("extension.expectSameId") }),
  Schema.Struct({ op: Schema.Literal("page.open"), ...Page.fields }).check(
    Schema.makeFilter(validRoutes),
  ),
  Schema.Struct({ op: Schema.Literal("page.navigate"), ...Page.fields }).check(
    Schema.makeFilter((input) => !input.decoy && validRoutes(input)),
  ),
  Schema.Struct({ op: Schema.Literal("popup.control"), control: Control }),
  Schema.Struct({
    op: Schema.Literal("page.control"),
    host: Schema.optionalKey(Text),
    control: PageControl,
  }).check(Schema.makeFilter(({ host, control }) => !("command" in control) || !!host)),
  Schema.Struct({ op: Schema.Literal("page.expectScript"), script: Id }),
  Schema.Struct({ op: Schema.Literal("page.expectAction"), script: Id, ...success }),
  Schema.Struct({ op: Schema.Literal("page.expectAction"), script: Id, ...failure }),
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
  Schema.Struct({ op: Schema.Literal("popup.expectAction"), ...success }),
  Schema.Struct({ op: Schema.Literal("popup.expectAction"), ...failure }),
  Schema.Struct({ op: Schema.Literal("popup.click"), selector: Text }),
  Schema.Struct({ op: Schema.Literal("popup.expectText"), selector: Text, ...match }),
  Schema.Struct({ op: Schema.Literal("popup.close") }),
  Schema.Struct({ op: Schema.Literal("newTab.open"), newTab: Id, ...tab }),
  Schema.Struct({ op: Schema.Literal("newTab.click"), ...element }),
  Schema.Struct({ op: Schema.Literal("newTab.fill"), ...element, value: Schema.String }),
  Schema.Struct({ op: Schema.Literal("newTab.expectText"), ...element, ...match }),
  Schema.Struct({ op: Schema.Literal("newTab.expectAttached"), ...element }),
  Schema.Struct({ op: Schema.Literal("newTab.expectAbsent"), ...element }),
  Schema.Struct({ op: Schema.Literal("newTab.reload"), ...tab }),
  Schema.Struct({ op: Schema.Literal("newTab.close"), ...tab }),
  Schema.Struct({ op: Schema.Literal("background.terminate") }),
  Schema.Struct({ op: Schema.Literal("background.expectRunning") }),
  Schema.Struct({ op: Schema.Literal("clipboard.expectText"), ...match }),
  Schema.Struct({
    op: Schema.Literal("storage.seed"),
    values: Schema.Record(Schema.NonEmptyString, Schema.Json).check(Schema.isMinProperties(1)),
    ...area,
  }),
  Schema.Struct({ op: Schema.Literal("storage.expectAll"), values: Schema.JsonObject, ...area }),
  Schema.Struct({
    op: Schema.Literal("storage.expectAbsent"),
    key: Schema.NonEmptyString,
    ...area,
  }),
  Schema.Struct({
    op: Schema.Literal("storage.expectRaw"),
    key: Schema.NonEmptyString,
    path: Schema.Array(Schema.Union([Schema.String, Index])),
    expected: Schema.Json,
    ...area,
  }),
  Schema.Struct({
    op: Schema.Literal("storage.checkpoint"),
    token: Token,
    keys: Schema.Array(Schema.NonEmptyString).check(Schema.isNonEmpty(), Schema.isUnique()),
  }),
  Schema.Struct({
    op: Schema.Literal("storage.expectUnchanged"),
    token: Token,
    millis: Index.check(Schema.isLessThanOrEqualTo(5000)),
  }),
  Schema.Struct({ op: Schema.Literal("storage.expect"), key: Id, record: RecordValue, ...area }),
  Schema.Struct({
    op: Schema.Literal("storage.expectFields"),
    key: Id,
    version: Version,
    fields: Fields,
    contains: Schema.Array(Schema.NonEmptyString).check(Schema.isUnique()),
    ...area,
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
export const BrowserOperation = Schema.Literals([
  ...new Set(steps.map((step) => step.fields.op.literal)),
])
export type BrowserOperation = typeof BrowserOperation.Type

/** Why an operation was refused. Only these strings cross a process boundary. */
export const Refusal = Schema.Literals([
  "This operation is not available at this point of the scenario.",
  "This operation requires an installed scenario.",
  "Only an installed scenario can set a fixture url or responses.",
  "Open a fixture page with page.open first.",
  "Open the popup first.",
  "Close the popup first.",
  "End the popup preview first.",
  "This new tab is not open.",
  "Close every new tab before upgrading.",
  "Declare this operation's service in uses.",
  "A scenario can record at most 256 operations.",
  "A standard scenario presses only its target shortcut.",
  "A standard scenario chooses only its target menu.",
  "The extension has no popup with this id.",
  "The extension has no new tab page with this id.",
  "New tab pages require Chrome.",
  "Main-world scripts have no trace hooks, so page.expectScript cannot observe them.",
])
export type Refusal = typeof Refusal.Type

export class Refused extends Error {
  constructor(readonly reason: Refusal) {
    super(reason)
  }
}

/** Bind the decoded document and every response to a declared offline origin. */
export function isFixturePage(
  step: Extract<BrowserStep, { op: "page.open" | "page.navigate" }>,
  installation: Installation,
) {
  const url = step.url && fixtureUrl(step.url)
  return (
    !!url &&
    installation.origins.includes(url.origin) &&
    validRoutes(step) &&
    (!step.decoy || installation.origins.includes(new URL(step.decoy.url).origin))
  )
}

const decodeRecord = Schema.decodeUnknownOption(RecordValue, { onExcessProperty: "error" })
const isObject = Schema.is(Schema.JsonObject)

/** Compare the raw stored record, including its version, inside the driver. */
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

type StorageRead = Extract<
  BrowserStep,
  {
    op:
      | "storage.expect"
      | "storage.expectFields"
      | "storage.expectAll"
      | "storage.expectAbsent"
      | "storage.expectRaw"
  }
>

/** Judge an expectation against everything a driver read from the step's storage area. */
export function matchesArea(step: StorageRead, values: Readonly<Record<string, unknown>>) {
  if (step.op === "storage.expectAll") return Equal.equals(values, step.values)
  if (step.op === "storage.expectAbsent") return !Object.hasOwn(values, step.key)
  if (!Object.hasOwn(values, step.key)) return false
  if (step.op !== "storage.expectRaw") return matchesStorage(step, values[step.key])
  let current = values[step.key]
  for (const segment of step.path) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, segment))
      return false
    if (Array.isArray(current) !== (typeof segment === "number") && segment !== "length")
      return false
    current = Reflect.get(current, segment)
  }
  return Equal.equals(current, step.expected)
}
