import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import type { WorkerRequest } from "../chrome/channel.ts"
import { Reply } from "../protocol.ts"
import type { BrowserStep } from "../testing/protocol.ts"

const decode = Schema.decodeUnknownOption(Reply, { onExcessProperty: "error" })

// The author API encodes the expected value with the action's success schema.
// Keep both the transport and the exact comparison on the driver side.
export async function expectAction(
  step: Extract<BrowserStep, { op: "popup.expectAction" | "page.expectAction" }>,
  send: (request: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    const request: WorkerRequest = {
      _tag: "lapel/Worker",
      action: step.action,
      payload: step.payload,
    }
    const reply = decode(await send(request))
    if (
      reply._tag === "Some" &&
      reply.value._tag === "Success" &&
      isDeepStrictEqual(reply.value.value, step.success)
    )
      return
  } catch {
    // A transport exception can contain request or reply values. Never retry.
  }
  throw new Error("Installed action did not return the expected success")
}
