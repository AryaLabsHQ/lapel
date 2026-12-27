import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import type { WorkerRequest } from "../chrome/channel.ts"
import { Reply } from "../protocol.ts"
import type { BrowserStep } from "../testing/protocol.ts"

const decode = Schema.decodeUnknownOption(Reply, { onExcessProperty: "error" })

// The author API encodes the expected value with the declared action schema.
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
    const expected =
      "error" in step
        ? { _tag: "Failure", error: step.error }
        : { _tag: "Success", value: step.success }
    const reply = decode(await send(request))
    if (reply._tag === "Some" && isDeepStrictEqual(reply.value, expected)) return
  } catch {
    // A transport exception can contain request or reply values. Never retry.
  }
  throw new Error("Installed action did not return the expected reply")
}
