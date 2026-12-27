import { expect, test } from "bun:test"
import { expectAction } from "../../src/cli/installed-action.ts"

const step = {
  op: "popup.expectAction",
  action: "Worker/Read",
  payload: { token: "PRIVATE_INPUT" },
  success: { ready: true, items: [{ id: 3 }] },
} as const

test("the installed driver sends only the encoded worker request and accepts an exact reply", async () => {
  const requests: unknown[] = []
  await expectAction(step, async (request) => {
    requests.push(request)
    return { _tag: "Success", value: { items: [{ id: 3 }], ready: true } }
  })
  expect(requests).toEqual([{ _tag: "lapel/Worker", action: step.action, payload: step.payload }])
})

test("missing, malformed, mismatched and failed replies cannot become success", async () => {
  for (const response of [
    undefined,
    null,
    step.success,
    { _tag: "Failure", error: step.success },
    { _tag: "Defect", message: "PRIVATE_DEFECT" },
    { _tag: "Success", value: step.success, extra: "PRIVATE_FIELD" },
    { _tag: "Success", value: { ready: true } },
    { _tag: "Success", value: { ready: true, items: [{ id: 3, extra: "PRIVATE_FIELD" }] } },
    { _tag: "Success", value: { ready: true, items: [{ id: "3" }] } },
  ]) {
    await expect(expectAction(step, async () => response)).rejects.toThrow(
      /^Installed action did not return the expected reply$/,
    )
  }
})

test("a channel failure is redacted and never retried", async () => {
  let sends = 0
  const call = expectAction(step, async () => {
    sends++
    throw new Error("PRIVATE_TRANSPORT")
  })
  await expect(call).rejects.toThrow(/^Installed action did not return the expected reply$/)
  expect(sends).toBe(1)
})

test("only a matching declared failure can satisfy an expected error", async () => {
  const { success: _, ...request } = step
  const error = { _tag: "Unavailable", reason: "PRIVATE_REASON" }
  const check = { ...request, error }
  await expectAction(check, async () => ({ _tag: "Failure", error }))
  for (const reply of [
    { _tag: "Success", value: error },
    { _tag: "Failure", error: { ...error, reason: "OTHER" } },
    { _tag: "Failure", error, extra: true },
    { _tag: "Defect", message: error.reason },
    undefined,
  ]) {
    await expect(expectAction(check, async () => reply)).rejects.toThrow(
      /^Installed action did not return the expected reply$/,
    )
  }
})
