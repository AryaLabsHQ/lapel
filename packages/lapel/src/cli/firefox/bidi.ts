import { Schema } from "effect"

const Packet = Schema.Union([
  Schema.Struct({ type: Schema.Literal("success"), id: Schema.Int, result: Schema.Unknown }),
  Schema.Struct({
    type: Schema.Literal("error"),
    id: Schema.Int,
    error: Schema.String,
    message: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("event"), method: Schema.String, params: Schema.Unknown }),
])
const Evaluation = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("success"),
    result: Schema.Struct({ type: Schema.Literal("string"), value: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literal("exception"),
    exceptionDetails: Schema.Struct({ text: Schema.String }),
  }),
])

// A lost reply leaves the browser's state unknown. Fail all in-flight commands
// and close the connection rather than replaying even a single request.
export async function connect(url: string) {
  const socket = new WebSocket(url)
  const opened = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const pending = new Map<number, PromiseWithResolvers<unknown>>()
  let sequence = 0
  function close(cause: unknown = new Error("Firefox disconnected")) {
    opened.reject(cause)
    for (const request of pending.values()) request.reject(cause)
    pending.clear()
    socket.close()
    closed.resolve()
  }
  socket.onopen = () => opened.resolve()
  socket.onerror = () => close(new Error("Firefox WebDriver BiDi connection failed"))
  socket.onclose = () => close()
  socket.onmessage = ({ data }) => {
    try {
      const packet = Schema.decodeUnknownSync(Packet)(JSON.parse(data))
      if (packet.type === "event") return
      const request = pending.get(packet.id)
      if (!request) throw new Error("Unexpected Firefox WebDriver BiDi response")
      pending.delete(packet.id)
      if (packet.type === "error") request.reject(new Error(`${packet.error}: ${packet.message}`))
      else request.resolve(packet.result)
    } catch (cause) {
      close(cause)
    }
  }
  const opening = setTimeout(
    () => close(new Error("Firefox WebDriver BiDi connection timed out")),
    5000,
  )
  try {
    await opened.promise
  } finally {
    clearTimeout(opening)
  }
  async function send(method: string, params: object = {}) {
    if (socket.readyState !== WebSocket.OPEN) throw new Error("Firefox disconnected")
    const id = ++sequence
    const request = Promise.withResolvers<unknown>()
    const timeout = setTimeout(() => close(new Error(`Firefox ${method} timed out`)), 15000)
    try {
      pending.set(id, request)
      socket.send(JSON.stringify({ id, method, params }))
      return await request.promise
    } finally {
      pending.delete(id)
      clearTimeout(timeout)
    }
  }
  async function evaluate(context: string, expression: string, sandbox?: string): Promise<unknown> {
    const result = Schema.decodeUnknownSync(Evaluation)(
      await send("script.evaluate", {
        target: { context, sandbox },
        expression: `(async()=>JSON.stringify((await (${expression})) ?? null))()`,
        awaitPromise: true,
      }),
    )
    if (result.type === "exception")
      throw new Error(`Firefox script error: ${result.exceptionDetails.text}`)
    return JSON.parse(result.result.value)
  }
  return { send, evaluate, close, closed: closed.promise }
}
