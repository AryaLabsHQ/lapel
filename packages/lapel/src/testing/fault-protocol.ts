import { Schema } from "effect"
import { ActionId } from "./controls.ts"

// A day covers alarms and long backoff without letting a repeating timer
// monopolize the worker for the rest of the case.
const maxAdvance = 86_400_000
const Token = Schema.Int.check(Schema.isGreaterThan(0))
const Key = Schema.NonEmptyString

/** Faults that change only the running extension worker. The host assigns no meaning to a token. */
export const faultArms = [
  Schema.Struct({ op: Schema.Literal("fault.refuseWrite"), token: Token, key: Key }),
  Schema.Struct({ op: Schema.Literal("fault.storageUnavailable"), token: Token }),
  Schema.Struct({ op: Schema.Literal("fault.dropReply"), token: Token, action: ActionId }),
  Schema.Struct({ op: Schema.Literal("fault.holdReply"), token: Token, action: ActionId }),
] as const

export const faultSteps = [
  ...faultArms,
  Schema.Struct({ op: Schema.Literal("fault.expectInjected"), token: Token }),
  Schema.Struct({ op: Schema.Literal("fault.recover"), token: Token }),
  Schema.Struct({ op: Schema.Literal("clock.pause") }),
  Schema.Struct({
    op: Schema.Literal("clock.advance"),
    millis: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxAdvance })),
  }),
  Schema.Struct({ op: Schema.Literal("clock.resume") }),
  Schema.Struct({ op: Schema.Literal("fixture.disconnect") }),
  Schema.Struct({ op: Schema.Literal("fixture.reconnect") }),
  Schema.Struct({
    op: Schema.Literal("storage.corrupt"),
    key: Key,
    value: Schema.Json,
    area: Schema.optionalKey(Schema.Literal("sync")),
  }),
] as const

export type FaultArm = (typeof faultArms)[number]["Type"]

export function isFaultArm(op: string): op is FaultArm["op"] {
  return faultArms.some((step) => step.fields.op.literal === op)
}

export const PageFaultAction = Schema.Literals(["refuse", "expect", "recover"])
const StorageLimit = Schema.Literals(["Space", "ItemSize", "ItemCount", "WriteRate"])

/** Refuse every storage write one extension page makes, until recovery. */
export const pageFault = {
  fault: Token,
  action: PageFaultAction,
  area: Schema.optionalKey(Schema.Literal("sync")),
  limit: Schema.optionalKey(StorageLimit),
}
export type PageFault = Schema.Struct<typeof pageFault>["Type"]

/** Only the request that arms a fault describes it. */
export const validPageFault = ({ action, area, limit }: PageFault) =>
  action === "refuse"
    ? area === "sync" || limit === undefined || limit === "Space"
    : area === undefined && limit === undefined
