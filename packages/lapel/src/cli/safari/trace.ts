import { Option } from "effect"
import { Diagnostic } from "../protocol.ts"
import { traceBuffer } from "../trace.ts"
import { decodeObservation, ivBytes } from "./trace-protocol.ts"

const freshness = 10_000

export function safariTraces() {
  const buffer = traceBuffer()
  const secret = crypto.getRandomValues(new Uint8Array(32))
  const key = crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["decrypt"])
  const seen = new Map<string, number>()
  let expectedWorker: string | null = null
  let observedWorker = false
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    development: false,
    maxRequestBodySize: 1024,
    async fetch(request) {
      const origin = request.headers.get("origin")
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/trace" ||
        !origin ||
        !/^safari-web-extension:\/\/[a-z0-9-]+$/i.test(origin)
      )
        return new Response(null, { status: 403 })
      const accepted = new Response(null, {
        status: 204,
        headers: { "Access-Control-Allow-Origin": origin },
      })
      try {
        const body = new Uint8Array(await request.arrayBuffer())
        const iv = body.subarray(0, ivBytes)
        const clear = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv },
          await key,
          body.subarray(ivBytes),
        )
        const item = decodeObservation(JSON.parse(new TextDecoder().decode(clear)))
        if (Option.isNone(item)) return accepted
        const { time, sequence, data } = item.value
        const now = Date.now()
        if (Math.abs(time - now) > freshness) return accepted
        // Retain every accepted IV through its entire freshness window. Drop
        // excess observations rather than make room for replays under load.
        for (const [id, expires] of seen) {
          if (expires >= now) break
          seen.delete(id)
        }
        const id = Buffer.from(iv).toString("hex")
        if (seen.size >= 4096 || seen.has(id)) return accepted
        seen.set(id, now + 2 * freshness)
        // Late events still belong to their trace, but only the candidate
        // worker can confirm startup. Packet timestamps cannot identify it.
        if (data.host === "worker" && data.revision === expectedWorker) observedWorker = true
        buffer.record(data, time, sequence)
      } catch {
        // Malformed and unauthenticated packets reveal nothing to the sender.
      }
      return accepted
    },
  })
  return {
    nonce: `${server.port}:${Buffer.from(secret).toString("base64")}`,
    clearRuns: buffer.clearRuns,
    expectWorker(revision: string | null) {
      expectedWorker = revision
      observedWorker = false
    },
    contexts() {
      const contexts = buffer.contexts().filter(({ host }) => host !== "worker")
      if (expectedWorker && observedWorker)
        contexts.push({ host: "worker", revision: expectedWorker })
      return contexts
    },
    last() {
      // Availability is session-wide. Keep earlier traces readable while
      // the new worker starts. lastTrace flags their old revision as stale.
      if (buffer.contexts().length === 0)
        throw new Diagnostic({
          code: "LAPEL_SAFARI_TRACE_UNAVAILABLE",
          status: "blocked",
          phase: "trace",
          target: "safari",
          message: "No authenticated Safari extension context has reported to this session.",
          next: "Check the development session's loaded revision and whether Safari permits loopback requests from the extension. See docs/trace.md.",
        })
      return buffer.last()
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true)
    },
  }
}
