import { lstatSync } from "node:fs"
import { Schema } from "effect"
import type { TargetName } from "../../target.ts"
import { endpoint, request, Status } from "./ipc.ts"

export async function sessionStatus(entry: string, target: TargetName = "chrome") {
  if (!lstatSync(endpoint(entry, target).root, { throwIfNoEntry: false })) return null
  return request(entry, { type: "status" }, Status, target)
}

export async function requestChrome(
  entry: string,
  revision: string,
  id: string,
  target: TargetName = "chrome",
  layer: "toolbar" | "chrome" = "chrome",
) {
  const { TestReceipt } = await import("../tests.ts")
  return request(entry, { type: layer, revision, id }, TestReceipt, target)
}

export async function requestTrace(entry: string, target: TargetName = "chrome") {
  const { TraceReport } = await import("../trace-protocol.ts")
  return request(entry, { type: "trace" }, Schema.NullOr(TraceReport), target)
}
