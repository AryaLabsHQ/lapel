import { Effect } from "effect"
import { PlanError } from "../resource.ts"
import type { Target } from "../target.ts"

const categories = [
  "authenticationInfo",
  "bookmarksInfo",
  "browsingActivity",
  "financialAndPaymentInfo",
  "healthInfo",
  "locationInfo",
  "personalCommunications",
  "personallyIdentifyingInfo",
  "searchTerms",
  "websiteActivity",
  "websiteContent",
] as const

type Category = (typeof categories)[number]
type OptionalCategory = Category | "technicalAndInteraction"
const allowed = /* @__PURE__ */ new Set<string>(categories)

export interface DataCollection {
  readonly required: readonly ["none"] | readonly [Category, ...Category[]]
  readonly optional?: readonly [OptionalCategory, ...OptionalCategory[]]
}

export interface FirefoxFields {
  readonly minimum_chrome_version?: never
  readonly background?: {
    readonly scripts: readonly ["worker.js"]
    readonly service_worker?: never
    readonly type?: never
  }
  readonly browser_specific_settings: {
    readonly safari?: never
    readonly gecko: {
      readonly id: string
      readonly strict_min_version: "153.0"
      readonly data_collection_permissions?: DataCollection
    }
  }
}

function validId(id: string) {
  return (
    typeof id === "string" &&
    id.length <= 80 &&
    (/^[a-zA-Z0-9._-]*@[a-zA-Z0-9._-]+$/.test(id) ||
      /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i.test(id))
  )
}

function validCollection(data: DataCollection) {
  if (
    !data ||
    !Object.hasOwn(data, "required") ||
    Object.keys(data).some((key) => key !== "required" && key !== "optional")
  )
    return false
  const { required, optional = [] } = data
  if (
    !Array.isArray(required) ||
    !required.length ||
    !Array.isArray(optional) ||
    (data.optional !== undefined && !optional.length)
  )
    return false
  return (
    new Set([...required, ...optional]).size === required.length + optional.length &&
    ((required.length === 1 && required[0] === "none") ||
      [...required].every((name) => allowed.has(name))) &&
    [...optional].every((name) => name === "technicalAndInteraction" || allowed.has(name))
  )
}

export const firefoxFields = /* @__PURE__ */ Effect.fn("Lapel.firefoxManifest")(function* (
  target: Extract<Target, { name: "firefox" }>,
  background: boolean,
) {
  const { id, dataCollection } = target
  if (!validId(id)) {
    return yield* new PlanError({
      message:
        "Firefox requires an add-on ID in email format (up to 80 characters) or a GUID in braces",
      details: { code: "LAPEL_FIREFOX_ID", field: "id", target: "firefox" },
    })
  }
  if (dataCollection !== undefined && !validCollection(dataCollection)) {
    return yield* new PlanError({
      message:
        "Invalid Firefox data collection declaration. Specify required categories or only 'none', and distinct optional categories.",
      details: {
        code: "LAPEL_FIREFOX_DATA_COLLECTION",
        field: "dataCollection",
        target: "firefox",
      },
    })
  }
  return {
    browser_specific_settings: {
      gecko: {
        id,
        strict_min_version: "153.0",
        ...(dataCollection && { data_collection_permissions: dataCollection }),
      },
    },
    ...(background && { background: { scripts: ["worker.js"] } }),
  } satisfies FirefoxFields
})
