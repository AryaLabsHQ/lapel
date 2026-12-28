import { Predicate, Schema } from "effect"
import { Command, Query } from "effect/ui"
import { validId } from "../resource.ts"

// Preserve ScenarioError.InvalidStep for callers. The reporter uses the
// captured site without exposing command names or the control's label.
export class MissingCoverage {
  constructor(readonly site: Error) {}
}

export const ActionId = Schema.String.check(
  Schema.makeFilter((id) => {
    const parts = id.split("/")
    return parts.length === 2 && parts.every(validId)
  }),
)
export const ScreenshotName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/))
const Text = Schema.String.check(Schema.isPattern(/\S/))
const contains = Schema.optionalKey(Schema.Boolean)
export const Locator = Schema.Union([
  Schema.Struct({ selector: Text }),
  Schema.Struct({
    role: Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9]*$/)),
    name: Text,
    contains,
  }),
])
export type Locator = typeof Locator.Type

const Key = Schema.String.check(
  Schema.isPattern(
    /^(?:Enter|Space|Escape|Tab|Shift\+Tab|Backspace|Delete|Arrow(?:Up|Right|Down|Left)|Home|End|[a-zA-Z0-9])$/,
  ),
)
const Index = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Dimension = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 }))
const size = { width: Dimension, height: Dimension }
const target = { locator: Locator }
const optionalTarget = { locator: Schema.optionalKey(Locator) }
const state = { ...target, value: Schema.Boolean }
const screenshot = { ...optionalTarget, name: ScreenshotName }
const command = Schema.optionalKey(ActionId)
const Property = Schema.String.check(Schema.isPattern(/^[a-zA-Z_-][a-zA-Z0-9_-]*$/))
const Channel = Schema.Literals(["red", "blue"])

const common = [
  Schema.Struct({
    kind: Schema.Literal("expectVisible"),
    ...target,
    timeoutMs: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30_000 })),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("expectAbsent"), ...target }),
  Schema.Struct({ kind: Schema.Literal("expectSingleLine"), ...target }),
  Schema.Struct({ kind: Schema.Literal("expectMinTarget"), ...target, ...size }),
  Schema.Struct({ kind: Schema.Literal("expectChecked"), ...state }),
  Schema.Struct({ kind: Schema.Literal("expectDisabled"), ...state }),
  Schema.Struct({ kind: Schema.Literal("expectFocused"), ...state }),
  Schema.Struct({ kind: Schema.Literal("expectSelected"), ...state }),
  Schema.Struct({ kind: Schema.Literal("expectValue"), ...target, value: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("expectText"), ...target, text: Text, contains }),
  Schema.Struct({
    kind: Schema.Literal("expectNoText"),
    ...target,
    text: Text,
    ignoreCase: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ kind: Schema.Literal("expectSize"), ...size }),
  Schema.Struct({ kind: Schema.Literal("expectNoOverflow"), ...optionalTarget }),
  Schema.Struct({ kind: Schema.Literal("hover"), ...target }),
  Schema.Struct({ kind: Schema.Literal("pointerDown"), ...target }),
  Schema.Struct({ kind: Schema.Literal("pointerUp"), ...target }),
  Schema.Struct({ kind: Schema.Literal("click"), ...target, command }),
  Schema.Struct({ kind: Schema.Literal("press"), ...optionalTarget, key: Key, command }).check(
    Schema.makeFilter(
      ({ command, locator, key }) =>
        !command || (!!locator && (key === "Enter" || key === "Space")),
    ),
  ),
  Schema.Struct({ kind: Schema.Literal("type"), ...target, text: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("fill"), ...target, text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("screenshot"), ...screenshot }),
  Schema.Struct({
    kind: Schema.Literal("expectScreenshot"),
    ...screenshot,
    maxDiffPixels: Schema.optionalKey(Index),
    threshold: Schema.optionalKey(
      Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    ),
  }),
] as const

const popup = [
  Schema.Struct({
    kind: Schema.Literal("preview"),
    ...size,
    zoom: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.25, maximum: 5 }))),
    forcedColors: Schema.optionalKey(Schema.Boolean),
    reducedMotion: Schema.optionalKey(Schema.Boolean),
  }).check(
    Schema.makeFilter(({ width, height, zoom = 1 }) => Math.max(width, height) * zoom <= 4096),
  ),
  Schema.Struct({ kind: Schema.Literal("endPreview") }),
  Schema.Struct({ kind: Schema.Literal("expectCaret"), ...target, index: Index }),
  Schema.Struct({ kind: Schema.Literal("expectMaxPadding"), ...target, pixels: Index }),
  Schema.Struct({ kind: Schema.Literal("expectNoTransition"), ...target, property: Property }),
  Schema.Struct({ kind: Schema.Literal("expectAbove"), ...target, other: Locator }),
  Schema.Struct({
    kind: Schema.Literal("expectAttribute"),
    ...target,
    attribute: Property,
    value: Schema.String,
    contains,
  }),
  Schema.Struct({ kind: Schema.Literal("expectFont"), ...target, family: Text }),
  Schema.Struct({
    kind: Schema.Literal("expectFontsLoaded"),
    families: Schema.Array(Text).check(Schema.isNonEmpty(), Schema.isUnique()),
  }),
  Schema.Struct({
    kind: Schema.Literal("expectColor"),
    ...target,
    property: Property,
    greater: Channel,
    less: Channel,
  }).check(Schema.makeFilter(({ greater, less }) => greater !== less)),
  Schema.Struct({ kind: Schema.Literal("expectNoLoopingAnimations") }),
] as const

const page = [
  Schema.Struct({
    kind: Schema.Literal("drag"),
    ...target,
    fromX: Index,
    fromY: Index,
    toX: Index,
    toY: Index,
  }),
  Schema.Struct({
    kind: Schema.Literal("expectBox"),
    ...target,
    x: Schema.optionalKey(Schema.Finite),
    y: Schema.optionalKey(Schema.Finite),
    rightInset: Schema.optionalKey(Schema.Finite),
    insideViewport: Schema.optionalKey(Schema.Boolean),
    maxWidth: Schema.optionalKey(Dimension),
    width: Schema.optionalKey(Dimension),
    height: Schema.optionalKey(Dimension),
    saveSize: Schema.optionalKey(ScreenshotName),
    sameSizeAs: Schema.optionalKey(ScreenshotName),
  }).check(
    Schema.makeFilter((box) => Object.keys(box).length > 2 && !(box.saveSize && box.sameSizeAs)),
  ),
  Schema.Struct({ kind: Schema.Literal("expectUrl"), ...target, url: Text }),
] as const

export const Control = Schema.Union([...common, ...popup])
export type Control = typeof Control.Type
export const PageControl = Schema.Union([...common, ...page])
export type PageControl = typeof PageControl.Type
export const ControlKind = Schema.Literals(
  [...common, ...popup, ...page].map((op) => op.fields.kind.literal),
)
export type ControlKind = typeof ControlKind.Type
export const PopupControlKind = Schema.Literals(Control.members.map((op) => op.fields.kind.literal))
export const PageControlKind = Schema.Literals(
  PageControl.members.map((op) => op.fields.kind.literal),
)

export type PanelCommand = (Command.Definition.Any | Query.Query.Any) & { readonly key: string }
export function commandId(command: PanelCommand) {
  return Command.isDefinition(command) || Predicate.hasProperty(command, Query.TypeId)
    ? command.key
    : ""
}

type Common = (typeof common)[number]["Type"]
type Size = Args<"expectSize">
type Match = { readonly contains?: boolean }
type Journey = { readonly command?: PanelCommand }
type Args<K extends (Control | PageControl)["kind"]> = Omit<
  Extract<Control | PageControl, { kind: K }>,
  "kind" | "locator"
>
type Compare = Omit<Args<"expectScreenshot">, "name">

function journey(options: Journey) {
  const { command, ...rest } = options
  return "command" in options ? { ...rest, command: commandId(options.command) } : rest
}

function surface<R, Extra>(run: (control: Common) => R, extras: (locator: Locator) => Extra) {
  function captures(locator?: Locator) {
    const target = locator ? { locator } : {}
    return {
      expectNoOverflow: () => run({ kind: "expectNoOverflow", ...target }),
      screenshot: (name: string) => run({ kind: "screenshot", name, ...target }),
      expectScreenshot: (name: string, options: Compare = {}) =>
        run({ ...options, kind: "expectScreenshot", name, ...target }),
    }
  }

  function locate(locator: Locator) {
    return {
      ...captures(locator),
      ...extras(locator),
      expectVisible: (options: { readonly timeoutMs?: number } = {}) =>
        run({ ...options, kind: "expectVisible", locator }),
      expectAbsent: () => run({ kind: "expectAbsent", locator }),
      expectChecked: (value = true) => run({ kind: "expectChecked", locator, value }),
      expectSelected: (value = true) => run({ kind: "expectSelected", locator, value }),
      expectDisabled: (value = true) => run({ kind: "expectDisabled", locator, value }),
      expectFocused: (value = true) => run({ kind: "expectFocused", locator, value }),
      expectValue: (value: string) => run({ kind: "expectValue", locator, value }),
      expectSingleLine: () => run({ kind: "expectSingleLine", locator }),
      expectMinTarget: (size: Size) => run({ ...size, kind: "expectMinTarget", locator }),
      expectText: (text: string, options: Match = {}) =>
        run({ ...options, kind: "expectText", locator, text }),
      expectNoText: (text: string, options: { readonly ignoreCase?: boolean } = {}) =>
        run({ ...options, kind: "expectNoText", locator, text }),
      hover: () => run({ kind: "hover", locator }),
      pointerDown: () => run({ kind: "pointerDown", locator }),
      pointerUp: () => run({ kind: "pointerUp", locator }),
      click: (options: Journey = {}) => run({ ...journey(options), kind: "click", locator }),
      press: (key: string, options: Journey = {}) =>
        run({ ...journey(options), kind: "press", locator, key }),
      type: (text: string) => run({ kind: "type", locator, text }),
      fill: (text: string) => run({ kind: "fill", locator, text }),
    }
  }
  function byRole(role: string, name: string, options: Match = {}) {
    return locate({ ...options, role, name })
  }
  return {
    ...captures(),
    button: (name: string, options?: Match) => byRole("button", name, options),
    switch: (name: string, options?: Match) => byRole("switch", name, options),
    byRole,
    locator: (selector: string) => locate({ selector }),
    press: (key: string) => run({ kind: "press", key }),
    expectSize: (size: Size) => run({ ...size, kind: "expectSize" }),
  }
}

const reference = Symbol("locator")
export function popupControls<R>(run: (control: Control) => R) {
  return {
    ...surface(run, (locator) => ({
      [reference]: locator,
      expectCaret: (index: number) => run({ kind: "expectCaret", locator, index }),
      expectMaxPadding: (pixels: number) => run({ kind: "expectMaxPadding", locator, pixels }),
      expectNoTransition: (property: string) =>
        run({ kind: "expectNoTransition", locator, property }),
      expectAbove: (other: { readonly [reference]: Locator }) =>
        run({ kind: "expectAbove", locator, other: other[reference] }),
      expectAttribute: (attribute: string, value: string, options: Match = {}) =>
        run({ ...options, kind: "expectAttribute", locator, attribute, value }),
      expectFont: (family: string) => run({ kind: "expectFont", locator, family }),
      expectColor: (property: string, greater: typeof Channel.Type, less: typeof Channel.Type) =>
        run({ kind: "expectColor", locator, property, greater, less }),
    })),
    expectFontsLoaded: (families: readonly string[]) =>
      run({ kind: "expectFontsLoaded", families }),
    expectNoLoopingAnimations: () => run({ kind: "expectNoLoopingAnimations" }),
    /** Interact with a separate extension document until endPreview restores the toolbar. */
    preview: (options: Args<"preview">) => run({ ...options, kind: "preview" }),
    endPreview: () => run({ kind: "endPreview" }),
  }
}

export function pageControls<R>(run: (control: PageControl) => R) {
  return surface(run, (locator) => ({
    drag: (options: Args<"drag">) => run({ ...options, kind: "drag", locator }),
    expectBox: (options: Args<"expectBox">) => run({ ...options, kind: "expectBox", locator }),
    expectUrl: (url: string) => run({ kind: "expectUrl", locator, url }),
  }))
}
