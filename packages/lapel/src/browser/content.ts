import { Effect, Exit, Option, Schema } from "effect"
import { type Endpoint, Reply, Request } from "../protocol.ts"
import { api } from "./platform.ts"

const decodeRequest = Schema.decodeUnknownOption(Request, { onExcessProperty: "error" })

export function execute(run: Effect.Effect<Reply>, respond: (reply: Reply) => void) {
  Effect.runCallback(run, {
    onExit: (exit) => {
      respond(
        Exit.isSuccess(exit)
          ? exit.value
          : Reply.cases.Defect.make({ message: "Content action failed unexpectedly" }),
      )
    },
  })
}

export function installContent(id: string, endpoints: readonly Endpoint[]): void {
  // A new copy of the bundle can run in the same isolated world on each injection.
  const installed = Symbol.for(`lapel:receiver:${id}`)
  if (Object.hasOwn(globalThis, installed)) return

  const actions = new Map(endpoints.map((endpoint) => [endpoint.id, endpoint]))
  const { runtime } = api()
  runtime.onMessage.addListener((message: unknown, sender, respond) => {
    if (!sender.id || sender.id !== runtime.id) return
    const envelope = globalThis.__LAPEL_TRACE__
      ? Option.getOrUndefined(globalThis.__LAPEL_TRACE__.receive(message))
      : undefined
    const request = envelope ? Option.some(envelope.request) : decodeRequest(message)
    if (Option.isNone(request)) return
    const { action, payload } = request.value
    const endpoint = actions.get(action)
    if (!endpoint) return

    const run = Effect.suspend(() => endpoint.handle(payload))
    execute(
      globalThis.__LAPEL_TRACE__ && envelope
        ? globalThis.__LAPEL_TRACE__.action(envelope.trace, action, run)
        : run,
      respond,
    )
    // Returning true keeps the channel open for an asynchronous response.
    return true
  })
  Object.defineProperty(globalThis, installed, { value: true })
}
