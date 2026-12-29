import { Equal, Schema } from "effect"
import { validId } from "../resource.ts"
import { ActionId, Chord, closing, Control, PageControl, TabControl } from "./controls.ts"
import { faultSteps, pageFault, validPageFault } from "./fault-protocol.ts"
import {
  fixtureBodyFields,
  fixturePageFields,
  fixtureResponse,
  fixtureSteps,
  fixtureUrl,
  isPlainPage,
  Media,
} from "./fixture-protocol.ts"

export { ControlKind } from "./controls.ts"

export const BrowserService = Schema.Literals([
  "background",
  "browser",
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
const journey = { command: Schema.optionalKey(ActionId) }
const rpc = { action: ActionId, payload: Schema.Json }
// Forbid the other field even when a decoder strips unknown properties.
const success = { ...rpc, success: Schema.Json, error: Schema.optionalKey(Schema.Never) }
const failure = { ...rpc, error: Schema.Json, success: Schema.optionalKey(Schema.Never) }
const page = {
  url: Schema.optionalKey(Schema.String),
  ...fixturePageFields,
  responses: Schema.optionalKey(Schema.Array(fixtureResponse)),
}
const HtmlPage = Schema.Struct({ html: Text, ...page })
const BodyPage = Schema.Struct({ ...fixtureBodyFields, ...page })

function validRoutes(input: typeof HtmlPage.Type | typeof BodyPage.Type) {
  if (input.url === undefined) return input.responses === undefined && isPlainPage(input)
  const document = fixtureUrl(input.url)
  // The url already says which scheme an installed page uses.
  if ("secure" in input && input.secure !== (document?.protocol === "https:")) return false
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
  Schema.Struct({ op: Schema.Literal("page.open"), ...HtmlPage.fields }).check(
    Schema.makeFilter(validRoutes),
  ),
  Schema.Struct({ op: Schema.Literal("page.open"), ...BodyPage.fields }).check(
    Schema.makeFilter(validRoutes),
  ),
  Schema.Struct({ op: Schema.Literal("page.navigate"), ...HtmlPage.fields }).check(
    Schema.makeFilter((input) => !input.decoy && validRoutes(input)),
  ),
  Schema.Struct({ op: Schema.Literal("page.navigate"), ...BodyPage.fields }).check(
    Schema.makeFilter((input) => !input.decoy && validRoutes(input)),
  ),
  Schema.Struct({ op: Schema.Literal("page.reload") }),
  // Chrome may load the earlier page again. The flag requires a restored one.
  Schema.Struct({
    op: Schema.Literal("page.back"),
    fromCache: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ op: Schema.Literal("page.press"), key: Chord }),
  Schema.Struct({ op: Schema.Literal("page.expectText"), selector: Text, ...match }),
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
  Schema.Struct({ op: Schema.Literal("popup.click"), selector: Text, ...journey, ...closing }),
  Schema.Struct({ op: Schema.Literal("popup.expectText"), selector: Text, ...match }),
  Schema.Struct({ op: Schema.Literal("popup.fault"), ...pageFault }).check(
    Schema.makeFilter(validPageFault),
  ),
  Schema.Struct({ op: Schema.Literal("popup.expectShortcutSettings") }),
  Schema.Struct({ op: Schema.Literal("popup.close") }),
  Schema.Struct({ op: Schema.Literal("newTab.open"), newTab: Id, ...tab }),
  Schema.Struct({ op: Schema.Literal("newTab.click"), ...element, ...journey, ...closing }),
  Schema.Struct({ op: Schema.Literal("newTab.fill"), ...element, value: Schema.String }),
  Schema.Struct({ op: Schema.Literal("newTab.expectText"), ...element, ...match }),
  Schema.Struct({ op: Schema.Literal("newTab.expectAttached"), ...element }),
  Schema.Struct({ op: Schema.Literal("newTab.expectAbsent"), ...element }),
  Schema.Struct({ op: Schema.Literal("newTab.reload"), ...tab }),
  Schema.Struct({ op: Schema.Literal("newTab.close"), ...tab }),
  Schema.Struct({ op: Schema.Literal("newTab.control"), ...tab, control: TabControl }),
  Schema.Struct({
    op: Schema.Literal("newTab.dialog"),
    ...tab,
    answer: Schema.Union([Schema.String, Schema.Literal(false)]),
  }),
  Schema.Struct({ op: Schema.Literal("newTab.media"), ...tab, media: Media }),
  Schema.Struct({ op: Schema.Literal("newTab.leave"), ...tab }),
  Schema.Struct({ op: Schema.Literal("newTab.fillRecovery"), ...tab }),
  Schema.Struct({ op: Schema.Literal("newTab.fault"), ...tab, ...pageFault }).check(
    Schema.makeFilter(validPageFault),
  ),
  Schema.Struct({ op: Schema.Literal("browser.restart") }),
  // One token for each new tab that was open, in the order they were opened.
  Schema.Struct({
    op: Schema.Literal("browser.restore"),
    newTab: Id,
    tokens: Schema.Array(Token).check(Schema.isUnique()),
  }),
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

type ChromeOnly = Extract<
  BrowserStep,
  | { op: "page.reload" | "page.back" | "page.press" | "page.expectText" | "popup.fault" }
  | { op: `browser.${string}` }
  | { body: string }
>
const chromeOperations: ReadonlySet<BrowserOperation> = new Set<ChromeOnly["op"]>([
  "page.reload",
  "page.back",
  "page.press",
  "page.expectText",
  "popup.fault",
  "browser.restart",
  "browser.restore",
])

/** Operations no other browser's driver performs. New tab pages have their own refusal. */
export function chromeOnly(step: BrowserStep): step is ChromeOnly {
  return chromeOperations.has(step.op) || "body" in step
}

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
  "This operation requires Chrome.",
  "Open a new tab before restoring the session.",
  "An installed scenario cannot restart its browser.",
  "Firefox cannot close a popup in the task of its click. Call popup.close() as the next step.",
  "Declare BrowserTest.Browser to keep Chrome's back/forward cache.",
  "Chrome loaded the page again instead of restoring it from its cache.",
  "There is no earlier page to go back to.",
  "No dialog used the earlier answer.",
  "A fault was never confirmed. After the write or reply it affects, call its expectInjected().",
  "Name the popup command that opens the shortcut settings.",
  "The page did not close after the click.",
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
