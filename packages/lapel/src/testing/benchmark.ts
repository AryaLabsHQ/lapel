import { Schema } from "effect"
import type { ScriptRegistration } from "../registration.ts"
import { type Resource, validId } from "../resource.ts"
import { fixtureBodyFields, fixtureUrl } from "./fixture-protocol.ts"

const Name = Schema.String.check(Schema.makeFilter(validId))
const Text = Schema.String.check(Schema.isPattern(/\S/))
const Positive = Schema.Finite.check(Schema.isGreaterThan(0))
const Count = Schema.Int.check(Schema.isGreaterThan(0))
const yes = Schema.optionalKey(Schema.Literal(true))

/** What must be true of the first element that matches. */
export const Condition = Schema.Struct({
  selector: Text,
  /** The element whose shadow root holds the match, open or closed. */
  within: Schema.optionalKey(Text),
  /** The fewest matches to accept. One by default. */
  atLeast: Schema.optionalKey(Count),
  /** False accepts an element that is attached and not yet visible. */
  visible: Schema.optionalKey(Schema.Boolean),
  focused: yes,
  editable: yes,
  enabled: yes,
  text: Schema.optionalKey(Text),
  /** Accept `text` anywhere in the element. */
  contains: yes,
}).check(Schema.makeFilter(({ text, contains }) => !contains || text !== undefined))
export type Condition = typeof Condition.Type

const Conditions = Schema.NonEmptyArray(Condition)

/** Moments every scenario reports, in milliseconds from the start of the navigation. */
export const moments = ["contentful", "scripts", "ready", "shown", "settled"] as const
const isMoment = Schema.is(Schema.Literals(moments))

const Limit = Schema.Struct({
  median: Schema.optionalKey(Positive),
  p90: Schema.optionalKey(Positive),
}).check(Schema.isMinProperties(1))
const Size = Schema.Struct({
  bytes: Schema.optionalKey(Count),
  gzip: Schema.optionalKey(Count),
}).check(Schema.isMinProperties(1))

const { secure: _, ...body } = fixtureBodyFields
const Url = Schema.String.check(Schema.makeFilter((value) => !!fixtureUrl(value)))
const page = <const U extends Schema.Struct.Fields>(url: U) =>
  Schema.Union([Schema.Struct({ ...url, html: Text }), Schema.Struct({ ...url, ...body })])
/** A script runs only on an address its declaration matches, so it needs one. */
const ScriptPage = page({ url: Url })
const TabPage = page({ url: Schema.optionalKey(Url) })

const options = {
  /** Raw stored values. They replace everything in both areas before each open. */
  storage: Schema.optionalKey(
    Schema.Struct({
      local: Schema.optionalKey(Schema.JsonObject),
      sync: Schema.optionalKey(Schema.JsonObject),
    }),
  ),
  /** Report when each of these first holds, on the way to `ready`. */
  milestones: Schema.optionalKey(
    Schema.Record(Name.check(Schema.makeFilter((name) => !isMoment(name))), Conditions),
  ),
  /** Someone can use the page once all of these hold at the same time. */
  ready: Conditions,
  /** Upper limits for `ready` in milliseconds and for the bytes the page loads at startup. */
  budget: Schema.optionalKey(
    Schema.Struct({
      cold: Schema.optionalKey(Limit),
      warm: Schema.optionalKey(Limit),
      startup: Schema.optionalKey(Size),
    }),
  ),
}
const registration = { name: Name, id: Name, ...options }

export const Scenario = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("newTab"), ...registration }),
  Schema.Struct({
    kind: Schema.Literal("popup"),
    ...registration,
    page: Schema.optionalKey(TabPage),
  }),
  Schema.Struct({ kind: Schema.Literal("content"), ...registration, page: ScriptPage }),
])
export type Scenario = typeof Scenario.Type

export const Suite = Schema.Struct({
  scenarios: Schema.NonEmptyArray(Scenario).check(
    Schema.makeFilter(
      (scenarios) => new Set(scenarios.map(({ name }) => name)).size === scenarios.length,
    ),
  ),
  /** The largest increase over `--compare` to accept, in percent. */
  regression: Schema.optionalKey(
    Schema.Struct({
      cold: Schema.optionalKey(Positive),
      warm: Schema.optionalKey(Positive),
      startup: Schema.optionalKey(Positive),
    }).check(Schema.isMinProperties(1)),
  ),
})
export type Suite = typeof Suite.Type

type Options<K extends Scenario["kind"]> = Omit<
  Extract<Scenario, { kind: K }>,
  "kind" | "name" | "id"
>
type NewTabPage = Resource<void> & { readonly surface: "newtab" }
type Panel = Resource<void> & { readonly commands: unknown; readonly surface?: never }
type Script = Resource<ScriptRegistration> & { readonly matches: readonly string[] }

/** Open the extension's new tab page. */
export const newTab = (name: string, page: NewTabPage, options: Options<"newTab">): Scenario => ({
  ...options,
  kind: "newTab",
  name,
  id: page.id,
})

/** Open the toolbar popup over a fixture page. */
export const popup = (name: string, panel: Panel, options: Options<"popup">): Scenario => ({
  ...options,
  kind: "popup",
  name,
  id: panel.id,
})

/** Open a fixture page that an automatic content script or overlay runs on. */
export const content = (name: string, script: Script, options: Options<"content">): Scenario => ({
  ...options,
  kind: "content",
  name,
  id: script.id,
})

/** Default-export the result from lapel.benchmarks.ts. The command checks it before any browser starts. */
export const make = (suite: Suite): Suite => suite
