import { Schema } from "effect"

export function fixtureUrl(value: string, fragment = false) {
  const url = URL.parse(value)
  return url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    (fragment || !value.includes("#")) &&
    !value.includes("*") &&
    (value === url.href || value === url.origin)
    ? url
    : undefined
}

const Route = Schema.String.check(Schema.makeFilter((value) => !!fixtureUrl(value)))
const Status = Schema.Int.check(
  Schema.makeFilter(
    (status) =>
      (status >= 200 && status <= 299 && status !== 204 && status !== 205) ||
      (status >= 400 && status <= 599),
  ),
)
const body = {
  url: Route,
  json: Schema.Json,
  status: Schema.optionalKey(Status),
  unavailable: Schema.optionalKey(Schema.Never),
}
const unavailable = {
  url: Route,
  unavailable: Schema.Literal(true),
  status: Schema.optionalKey(Schema.Never),
  json: Schema.optionalKey(Schema.Never),
}
export const fixtureResponse = Schema.Union([Schema.Struct(body), Schema.Struct(unavailable)])
const method = Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"])
export const ServiceRoute = Schema.Union([
  Schema.Struct({ ...body, method, stall: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({ ...unavailable, method, stall: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({
    method,
    url: Route,
    stall: Schema.Literal(true),
    status: Schema.optionalKey(Schema.Never),
    json: Schema.optionalKey(Schema.Never),
    unavailable: Schema.optionalKey(Schema.Never),
  }),
])

const Size = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(4096))
const Viewport = Schema.Struct({ width: Size, height: Size })
const Media = Schema.Struct({
  colorScheme: Schema.optionalKey(Schema.Literals(["light", "dark", "no-preference"])),
  reducedMotion: Schema.optionalKey(Schema.Literals(["reduce", "no-preference"])),
}).check(Schema.makeFilter((input) => !!input.colorScheme || !!input.reducedMotion))
const Time = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 }))
const text = Schema.String.check(Schema.isPattern(/\S/))
const element = Schema.Struct({ selector: text, html: text })
export const fixturePageFields = {
  fragment: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^#:~:text=[^\s#*]+$/))),
  viewport: Schema.optionalKey(Viewport),
  media: Schema.optionalKey(Media),
  time: Schema.optionalKey(Time),
  decoy: Schema.optionalKey(
    Schema.Struct({ url: Route, html: text, expectAbsent: Schema.optionalKey(text) }),
  ),
}

export function isPlainPage(input: { readonly html: string }) {
  return Object.keys(fixturePageFields).every((key) => !Object.hasOwn(input, key))
}

export const fixtureSteps = [
  Schema.Struct({ op: Schema.Literal("page.expectActive") }),
  Schema.Struct({ op: Schema.Literal("fixture.service"), route: ServiceRoute }),
  Schema.Struct({
    op: Schema.Literal("fixture.expectPending"),
    route: Schema.Struct({ method, url: Route }),
  }),
  Schema.Struct({
    op: Schema.Literal("page.permission"),
    permission: Schema.Struct({
      name: Schema.Literal("notifications"),
      state: Schema.Literals(["granted", "denied"]),
    }),
  }),
  Schema.Struct({ op: Schema.Literal("page.viewport"), viewport: Viewport }),
  Schema.Struct({ op: Schema.Literal("page.media"), media: Media }),
  Schema.Struct({ op: Schema.Literal("page.time"), time: Time }),
  Schema.Struct({ op: Schema.Literal("page.fetch"), url: Route }),
  Schema.Struct({
    op: Schema.Literal("page.history"),
    kind: Schema.Literals(["pushState", "replaceState", "hash", "back"]),
    url: Schema.String.check(Schema.makeFilter((value) => !!fixtureUrl(value, true))),
    append: Schema.optionalKey(element),
  }),
] as const
