import { type Cause, Effect, Exit, type Fiber, Option, Schema, Scope } from "effect"
import { defect, type Route } from "../chrome/channel.ts"
import { Reply } from "../protocol.ts"

const id = Schema.Int
// The action's own schemas check the payload and the value inside a reply.
const Message = Schema.TaggedUnion({
  Call: { id, action: Schema.String, payload: Schema.Unknown },
  Cancel: { id },
})
type Message = typeof Message.Type
const Answer = Schema.Struct({ id, reply: Reply })
const strict = { onExcessProperty: "error" } as const
const decodeMessage = Schema.decodeUnknownOption(Message, strict)
const decodeAnswer = Schema.decodeUnknownOption(Answer, strict)

type Settle = (reply: Effect.Effect<unknown, "Stopped">) => void
interface Running {
  readonly worker: Worker
  readonly waiting: Map<number, Settle>
}

/**
 * One dedicated worker for a page, started by its first call and stopped with the page's Scope.
 * A crash fails the calls in flight without repeating them. The next call starts another worker.
 */
export function connect(file: string, name: string, scope: Scope.Scope) {
  let running: Running | undefined
  let closed = false
  let calls = 0

  function stop(current: Running) {
    if (running === current) running = undefined
    current.worker.terminate()
    const waiting = [...current.waiting.values()]
    current.waiting.clear()
    for (const settle of waiting) settle(Effect.fail("Stopped"))
  }

  function start() {
    const worker = new Worker(file, { name })
    const current: Running = { worker, waiting: new Map() }
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      const answer = decodeAnswer(data)
      if (Option.isNone(answer)) return stop(current)
      const { id, reply } = answer.value
      // An interrupted call no longer waits for its answer.
      current.waiting.get(id)?.(Effect.succeed(reply))
      current.waiting.delete(id)
    }
    worker.onerror = () => stop(current)
    worker.onmessageerror = () => stop(current)
    return current
  }

  Effect.runSync(
    Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        closed = true
        if (running) stop(running)
      }),
    ),
  )

  return (action: string, payload: Schema.Json): Effect.Effect<unknown, "Stopped"> =>
    Effect.callback((resume) => {
      if (closed) return resume(Effect.fail("Stopped"))
      running ??= start()
      const current = running
      const id = calls++
      const post = (message: Message) => current.worker.postMessage(message)
      current.waiting.set(id, resume)
      post(Message.cases.Call.make({ id, action, payload }))
      return Effect.sync(() => {
        if (current.waiting.delete(id)) post(Message.cases.Cancel.make({ id }))
      })
    })
}

declare const self: {
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
  postMessage(answer: typeof Answer.Type): void
}

/** Answer the page that started this worker. Nothing else can reach it. */
export function installCompute(routes: readonly Route[]) {
  const running = new Map<number, Fiber.Fiber<Reply, Cause.NoSuchElementError>>()
  self.addEventListener("message", ({ data }) => {
    const message = decodeMessage(data)
    if (Option.isNone(message)) return
    if (message.value._tag === "Cancel") {
      running.get(message.value.id)?.interruptUnsafe()
      return
    }
    const { id, action, payload } = message.value
    const route = routes.find((route) => route.id === action)
    const fiber = Effect.runFork(route?.accept(payload, {}) ?? Effect.succeed(defect()))
    running.set(id, fiber)
    fiber.addObserver((exit) => {
      running.delete(id)
      if (Exit.isSuccess(exit)) self.postMessage({ id, reply: exit.value })
    })
  })
}
