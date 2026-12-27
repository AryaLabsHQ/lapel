import { traceBuffer } from "../trace.ts"
import { tracePrefix } from "../trace-protocol.ts"

// Firefox BiDi does not expose extension event pages as browsing contexts.
// Ordinary pages can also write console output, so only accept the private
// prefix compiled into this isolated development session's extension worlds.
export function firefoxTraces(nonce: string) {
  const buffer = traceBuffer()
  const prefix = tracePrefix + nonce
  return {
    last: buffer.last,
    clearRuns: buffer.clearRuns,
    contexts: buffer.contexts,
    record(line: string) {
      if (line.length > 2048 || !line.startsWith(`console.debug: "${prefix}`)) return
      try {
        const data: unknown = JSON.parse(line.slice("console.debug: ".length))
        if (typeof data === "string" && data.startsWith(prefix))
          buffer.record(JSON.parse(data.slice(prefix.length)), Date.now())
      } catch {
        // Truncated, malformed or unrelated console entries are not traces.
      }
    },
  }
}
