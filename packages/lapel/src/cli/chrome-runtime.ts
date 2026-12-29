import type { BrowserContext } from "playwright"
import type { BrowserError } from "./failure.ts"

interface RuntimeEvents {
  debug?(origin: string, text: string, time: number): void
  error?(origin: string, error: BrowserError, time: number): void
}

/** An extension page logs this when the driver closes it. Nothing it raises later is reported. */
export const closingMark = `lapel/closing/${crypto.randomUUID()}`

// Toolbar bubbles are "other" targets and do not appear in Playwright's page
// list. Read buffered startup events over the private CDP pipe. Attribute them
// by execution world, never by a forgeable sourceURL or a stack frame.
export async function observeChromeRuntime(context: BrowserContext, events: RuntimeEvents) {
  const browser = context.browser()
  if (!browser) throw new Error("Cannot observe the isolated browser")
  const session = await browser.newBrowserCDPSession()
  // In a development session, unrelated tabs may already run this extension.
  // Keep watching its existing worker, which also handles the fixture's events.
  const existing = events.error
    ? new Set((await session.send("Target.getTargets")).targetInfos.map((t) => t.targetId))
    : undefined
  const targets = new Map<string, { type: string; worlds: Map<number, string> }>()
  session.on("Target.receivedMessageFromTarget", ({ sessionId, message }) => {
    const target = targets.get(sessionId)
    if (!target) return
    const { worlds, type } = target
    const { method, params } = JSON.parse(message)
    switch (method) {
      case "Runtime.executionContextsCleared":
        worlds.clear()
        break
      case "Runtime.executionContextDestroyed":
        worlds.delete(params.executionContextId)
        break
      case "Runtime.executionContextCreated": {
        const { origin, id } = params.context
        const match = /^chrome-extension:\/\/[a-p]{32}(?=\/|$)/.exec(origin)
        if (match) worlds.set(id, match[0])
        else worlds.delete(id)
        break
      }
      case "Runtime.exceptionThrown":
      case "Runtime.consoleAPICalled": {
        const exception = method === "Runtime.exceptionThrown"
        if (!exception && params.args[0]?.value === closingMark) {
          targets.delete(sessionId)
          return
        }
        const origin = worlds.get(
          exception ? params.exceptionDetails.executionContextId : params.executionContextId,
        )
        if (!origin) return
        const context = type === "service_worker" ? "worker" : type === "other" ? "popup" : "page"
        if (exception) {
          const kind =
            params.exceptionDetails.text === "Uncaught (in promise)" ? "rejection" : "exception"
          events.error?.(origin, { context, kind }, params.timestamp)
        } else if (params.type === "error" || params.type === "assert") {
          events.error?.(
            origin,
            { context, kind: params.type === "error" ? "console.error" : "console.assert" },
            params.timestamp,
          )
        } else if (events.debug && params.type === "debug" && params.args.length === 1) {
          const text = params.args[0].value
          if (typeof text === "string") events.debug(origin, text, params.timestamp)
        }
      }
    }
  })
  session.on("Target.detachedFromTarget", ({ sessionId }) => targets.delete(sessionId))
  session.on("Target.targetCreated", async ({ targetInfo: { type, targetId } }) => {
    if (type !== "service_worker" && existing?.has(targetId)) return
    if (!["page", "other", "service_worker", "iframe"].includes(type)) return
    try {
      const { sessionId } = await session.send("Target.attachToTarget", { targetId })
      targets.set(sessionId, { type, worlds: new Map() })
      await session.send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({ id: 1, method: "Runtime.enable" }),
      })
    } catch {
      // Targets can disappear before attachment, particularly during reload.
    }
  })
  await session.send("Target.setDiscoverTargets", { discover: true })
  return session
}
