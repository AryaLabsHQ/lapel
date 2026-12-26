import { Effect, Exit, Option, Schema } from "effect"
import { type Endpoint, Reply, Request } from "../protocol.ts"

const decodeRequest = Schema.decodeUnknownOption(Request, { onExcessProperty: "error" })

export function installContent(id: string, endpoints: readonly Endpoint[]): void {
  // A new copy of the bundle can run in the same isolated world on each injection.
  const installed = Symbol.for(`lapel:receiver:${id}`)
  if (Object.hasOwn(globalThis, installed)) return

  const actions = new Map(endpoints.map((endpoint) => [endpoint.id, endpoint]))
  chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
    if (!sender.id || sender.id !== chrome.runtime.id) return
    const request = decodeRequest(message)
    if (Option.isNone(request)) return
    const { action, payload } = request.value
    const endpoint = actions.get(action)
    if (!endpoint) return

    Effect.runCallback(
      Effect.suspend(() => endpoint.handle(payload)),
      {
        onExit: (exit) => {
          respond(
            Exit.isSuccess(exit)
              ? exit.value
              : Reply.cases.Defect.make({ message: "Content action failed unexpectedly" }),
          )
        },
      },
    )
    // Returning true keeps the channel open for an asynchronous response.
    return true
  })
  Object.defineProperty(globalThis, installed, { value: true })
}
