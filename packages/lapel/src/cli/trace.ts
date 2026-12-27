import { Option, Schema } from "effect"
import type { BrowserContext } from "playwright"
import type { TargetName } from "../target.ts"
import { requestTrace, sessionStatus } from "./dev/client.ts"
import { Diagnostic } from "./protocol.ts"
import {
  maxTraceEvents,
  TraceContext,
  TraceEvent,
  type TraceReport,
  tracePrefix,
} from "./trace-protocol.ts"

const decode = Schema.decodeUnknownOption(Schema.Union([TraceEvent, TraceContext]), {
  onExcessProperty: "error",
})

interface Stamp {
  readonly time: number
  readonly sequence: number
}

// Safari sends each event independently. Preserve emission order when
// observations from one host share a millisecond but arrive out of order.
const compare = (a: Stamp, b: Stamp) => a.time - b.time || a.sequence - b.sequence

export function traceBuffer() {
  let since = -Infinity
  const contexts = new Map<string, TraceContext>()
  const runs = new Map<
    string,
    { started?: Stamp; events: Array<Stamp & { event: TraceEvent }>; truncated: boolean }
  >()
  function record(value: unknown, time: number, sequence = 0) {
    const parsed = decode(value)
    if (Option.isNone(parsed)) return
    const event = parsed.value
    contexts.set(event.host, { host: event.host, revision: event.revision })
    if (!("trace" in event) || time < since) return
    let run = runs.get(event.trace)
    if (!run) {
      if (runs.size >= 16) {
        const [first] = runs.keys()
        if (first) runs.delete(first)
      }
      run = { events: [], truncated: false }
      runs.set(event.trace, run)
    }
    if (event.root) {
      if (run.started !== undefined) return
      run.started = { time, sequence }
    }
    if (run.events.length === maxTraceEvents) {
      run.truncated = true
      // The root can arrive after events buffered by a different Chrome target.
      if (!event.root) return
      run.events.pop()
    }
    run.events.push({ time, sequence, event })
  }
  function last(): TraceReport | null {
    // A long-running command finishing after a newer one must not steal --last.
    const pending = { time: -Infinity, sequence: 0 }
    const [run] = [...runs.values()].sort((a, b) =>
      compare(b.started ?? pending, a.started ?? pending),
    )
    if (run?.started === undefined) return null
    const events = run.events.sort(compare).map(({ event }) => event)
    const root = events.find((e) => e.root)
    if (!root) return null
    return { trace: root.trace, revision: root.revision, events, truncated: run.truncated }
  }
  // The same installed revision can serve a new test catalog. Preserve host
  // observations, but discard prior runs and their delayed startup events.
  function clearRuns() {
    since = Date.now()
    runs.clear()
  }
  return { record, last, clearRuns, contexts: () => [...contexts.values()] }
}

// Toolbar bubbles are "other" targets and do not appear in Playwright's page
// list. Read them over the private CDP pipe, including buffered startup events.
// Check the execution world's real origin, never the script's forgeable URL.
export async function collectTraces(context: BrowserContext) {
  const browser = context.browser()
  if (!browser) throw new Error("Cannot observe the isolated browser")
  const session = await browser.newBrowserCDPSession()
  const buffer = traceBuffer()
  const worlds = new Map<string, Map<number, string>>()
  let origin: string | undefined
  const pending: Array<{ world: string; value: unknown; time: number }> = []
  const accept = (world: string, value: unknown, time: number) => {
    if (origin === undefined) {
      if (pending.length < 64) pending.push({ world, value, time })
    } else if (world === origin) buffer.record(value, time)
  }
  session.on("Target.receivedMessageFromTarget", ({ sessionId, message }) => {
    const known = worlds.get(sessionId)
    if (!known) return
    const { method, params } = JSON.parse(message)
    switch (method) {
      case "Runtime.executionContextsCleared":
        known.clear()
        break
      case "Runtime.executionContextDestroyed":
        known.delete(params.executionContextId)
        break
      case "Runtime.executionContextCreated": {
        const { origin, id } = params.context
        const match = /^chrome-extension:\/\/[a-p]{32}(?=\/|$)/.exec(origin)
        if (match) known.set(id, match[0])
        break
      }
      case "Runtime.consoleAPICalled": {
        const world = known.get(params.executionContextId)
        if (!world || params.type !== "debug" || params.args.length !== 1) return
        const text = params.args[0].value
        if (typeof text !== "string" || text.length > 1024 || !text.startsWith(tracePrefix)) return
        try {
          accept(world, JSON.parse(text.slice(tracePrefix.length)), params.timestamp)
        } catch {
          // An extension can also log arbitrary debug strings.
        }
      }
    }
  })
  session.on("Target.detachedFromTarget", ({ sessionId }) => worlds.delete(sessionId))
  session.on("Target.targetCreated", async ({ targetInfo: { type, targetId } }) => {
    if (!["page", "other", "service_worker", "iframe"].includes(type)) return
    try {
      const { sessionId } = await session.send("Target.attachToTarget", { targetId })
      worlds.set(sessionId, new Map())
      await session.send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({ id: 1, method: "Runtime.enable" }),
      })
    } catch {
      // Targets can disappear before attachment, particularly during reload.
    }
  })
  await session.send("Target.setDiscoverTargets", { discover: true })
  return {
    last: buffer.last,
    clearRuns: buffer.clearRuns,
    contexts: buffer.contexts,
    loaded(id: string) {
      origin = `chrome-extension://${id}`
      for (const item of pending.splice(0)) accept(item.world, item.value, item.time)
    },
  }
}

export async function lastTrace(entry: string, target: TargetName = "chrome") {
  const trace = await requestTrace(entry, target)
  if (!trace)
    throw new Diagnostic({
      code: "LAPEL_TRACE_EMPTY",
      phase: "trace",
      target,
      message: "No command or binding trace was observed in this development session.",
      next:
        target === "safari"
          ? "Check session.contexts with bun lapel check --target safari --changed --json. SafariDriver cannot trigger extension actions."
          : `Open the extension and use a command, then run bun lapel trace --target ${target} --last --json.`,
    })
  const status = await sessionStatus(entry, target)
  const stale =
    !status ||
    status.stale ||
    status.loaded !== trace.revision ||
    trace.events.some((event) => event.revision !== trace.revision)
  return { ...trace, stale }
}
