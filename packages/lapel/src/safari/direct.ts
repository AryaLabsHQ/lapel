import { Effect, Option, Schema } from "effect"
import { execute } from "../browser/content.ts"
import type { DirectInvocation } from "../browser/dispatch.ts"
import { api } from "../browser/platform.ts"
import type { Endpoint, Reply } from "../protocol.ts"

// The generated invocation and its receiver share only the extension's isolated world.
export const directKey = (scriptId: string) => `lapel:direct:${scriptId}`

const Receipt = Schema.TaggedStruct("lapel/DirectReply", {
  action: Schema.String,
  token: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
})
const decode = Schema.decodeUnknownOption(Receipt, { onExcessProperty: "error" })

export const directInvocation: DirectInvocation = (action, result) => {
  const receipt = decode(result)
  if (Option.isSome(receipt) && receipt.value.action === action) return receipt.value
}

// Bound unclaimed replies if the worker disappears or the document changes.
const maxPending = 64
const claimWindow = 30_000

interface Pending {
  readonly action: string
  readonly reply: Promise<Reply>
  readonly expires: number
  readonly timer: ReturnType<typeof setTimeout>
}

export function installDirect(
  id: string,
  actions: ReadonlyMap<string, Endpoint>,
  directActions: readonly string[],
) {
  const key = Symbol.for(directKey(id))
  if (Object.hasOwn(globalThis, key)) return
  const pending = new Map<string, Pending>()
  const { runtime } = api()
  runtime.onMessage.addListener((message, sender, respond) => {
    if (!sender.id || sender.id !== runtime.id) return
    const receipt = decode(message)
    if (Option.isNone(receipt)) return
    const { token, action } = receipt.value
    const item = pending.get(token)
    if (!item || item.action !== action) return
    pending.delete(token)
    clearTimeout(item.timer)
    if (Date.now() >= item.expires) return
    void item.reply.then(respond)
    return true
  })

  // Safari grants activation during the first injection, but does not await
  // a file's returned promise. Start now and return only a one-use receipt.
  Object.defineProperty(globalThis, key, {
    value: (action: string) => {
      const endpoint = actions.get(action)
      if (!endpoint || !directActions.includes(action) || pending.size >= maxPending) return
      const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
      if (pending.has(token)) return
      const { promise, resolve } = Promise.withResolvers<Reply>()
      pending.set(token, {
        action,
        reply: promise,
        expires: Date.now() + claimWindow,
        timer: setTimeout(() => pending.delete(token), claimWindow),
      })
      const run = Effect.suspend(() => endpoint.handle(null))
      execute(globalThis.__LAPEL_TRACE__?.action(undefined, action, run) ?? run, resolve)
      return Receipt.make({ action, token })
    },
  })
}
