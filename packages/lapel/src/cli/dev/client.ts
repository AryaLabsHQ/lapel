import { lstatSync } from "node:fs"
import { Schema } from "effect"
import { endpoint, request, Status } from "./ipc.ts"

export async function sessionStatus(entry: string) {
  if (!lstatSync(endpoint(entry).root, { throwIfNoEntry: false })) return null
  return request(entry, { type: "status" }, Status)
}

export async function requestChrome(entry: string, revision: string, id: string) {
  const { TestReceipt } = await import("../tests.ts")
  return request(entry, { type: "chrome", revision, id }, TestReceipt)
}

export async function requestTrace(entry: string) {
  const { TraceReport } = await import("../trace-protocol.ts")
  return request(entry, { type: "trace" }, Schema.NullOr(TraceReport))
}
