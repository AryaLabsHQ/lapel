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
export const Status = Schema.Int.check(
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
export const Media = Schema.Struct({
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

export function isPlainPage(input: object) {
  return Object.keys(fixturePageFields).every((key) => !Object.hasOwn(input, key))
}

const HeaderName = Schema.String.check(
  Schema.makeFilter(
    (name) =>
      /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) &&
      !["content-type", "content-length", "content-encoding", "transfer-encoding"].includes(name),
  ),
)
const HeaderValue = Schema.String.check(Schema.isPattern(/^[\t\x20-\x7e]*$/))
/** Any HTTP document. The author's headers are the only policy it carries. */
export const fixtureBodyFields = {
  body: Schema.String,
  contentType: Schema.String.check(
    Schema.isPattern(
      /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*[a-z0-9-]+="?[\w.+-]+"?)*$/i,
    ),
  ),
  headers: Schema.optionalKey(Schema.Record(HeaderName, HeaderValue)),
  status: Schema.optionalKey(Status),
  secure: Schema.optionalKey(Schema.Boolean),
}

/** Response fields shared by both ways of writing a fixture page. */
export function fixtureDocument(
  page:
    | { readonly html: string }
    | {
        readonly body: string
        readonly contentType: string
        readonly headers?: Readonly<Record<string, string>>
        readonly status?: number
      },
  policy: string,
) {
  return "html" in page
    ? {
        status: 200,
        contentType: "text/html",
        headers: { "content-security-policy": policy },
        body: page.html,
      }
    : {
        status: page.status ?? 200,
        contentType: page.contentType,
        headers: { ...page.headers },
        body: page.body,
      }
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
