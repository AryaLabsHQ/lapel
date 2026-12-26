import { isAbsolute } from "node:path"
import { Schema } from "effect"

const isReply = Schema.is(Schema.Struct({ value: Schema.Unknown }))
const Identifier = Schema.String.check(Schema.isPattern(/^[\w-][\w.@-]*$/))
const isIdentifier = Schema.is(Identifier)
const isSession = Schema.is(
  Schema.Struct({ sessionId: Identifier, capabilities: Schema.optional(Schema.Unknown) }),
)
const isDesktopSafari = Schema.is(
  Schema.Struct({
    browserName: Schema.String.check(Schema.isPattern(/^safari$/i)),
    platformName: Schema.String.check(Schema.isPattern(/^mac(os)?$/i)),
    browserVersion: Schema.String.check(Schema.isPattern(/^\d+(\.\d+)*$/)),
  }),
)

type Method = "GET" | "POST" | "DELETE"

export type Safari = Awaited<ReturnType<typeof connectSafari>>

// Only the launcher supplies the endpoint and lifetime of its own child. A
// redirect or transparent replay could install the extension a second time.
export async function connectSafari(endpoint: string, lifetime?: AbortSignal) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(endpoint)?.[1]
  if (!port || Number(port) > 65535) throw new Error("Expected a local SafariDriver endpoint")

  async function request(method: Method, path: string, body?: unknown) {
    if (lifetime?.aborted) throw new Error("SafariDriver exited")
    const timeout = AbortSignal.timeout(method === "DELETE" ? 3000 : 15000)
    const signal = lifetime ? AbortSignal.any([lifetime, timeout]) : timeout
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      signal,
      proxy: false,
      redirect: "error",
      keepalive: false,
      ...(method === "POST" && {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      }),
    }).catch(() => undefined)
    // WebDriver error messages and malformed replies may contain page data,
    // script arguments or local paths. Never forward them into CLI diagnostics.
    const reply: unknown = await response?.json().catch(() => undefined)
    if (signal.aborted)
      throw new Error(lifetime?.aborted ? "SafariDriver exited" : "SafariDriver command timed out")
    if (!response) throw new Error("SafariDriver connection failed")
    if (!response.ok) throw new Error(`SafariDriver command failed (HTTP ${response.status})`)
    if (!isReply(reply)) throw new Error("Malformed SafariDriver response")
    return reply.value
  }

  async function remove(path: string) {
    if ((await request("DELETE", path)) !== null)
      throw new Error("Malformed SafariDriver deletion response")
  }

  const session = await request("POST", "/session", {
    capabilities: { alwaysMatch: { browserName: "Safari", platformName: "macOS" } },
  })
  if (!isSession(session)) throw new Error("Malformed SafariDriver session")
  const prefix = `/session/${session.sessionId}`
  const { capabilities } = session
  if (!isDesktopSafari(capabilities) || Number.parseInt(capabilities.browserVersion, 10) < 27) {
    await remove(prefix)
    throw new Error("Safari 27+ on macOS required")
  }

  let closed = false
  async function send(method: Method, path: string, body?: unknown) {
    if (closed) throw new Error("SafariDriver session closed")
    if (!/^(\/[\w-][\w.@-]*)+$/.test(path)) throw new Error("Invalid SafariDriver command path")
    return request(method, prefix + path, body)
  }

  return {
    version: capabilities.browserVersion,
    send,
    execute(script: string, args: readonly unknown[] = []) {
      return send("POST", "/execute/sync", { script, args })
    },
    async install(path: string) {
      if (!isAbsolute(path)) throw new Error("Expected an absolute Safari extension path")
      const id = await send("POST", "/webextension", { type: "path", path })
      if (!isIdentifier(id)) throw new Error("Invalid Safari extension ID")
      return id
    },
    async uninstall(id: string) {
      if (closed) throw new Error("SafariDriver session closed")
      if (!isIdentifier(id)) throw new Error("Invalid Safari extension ID")
      await remove(`${prefix}/webextension/${id}`)
    },
    async [Symbol.asyncDispose]() {
      if (closed) return
      closed = true
      if (!lifetime?.aborted) await remove(prefix)
    },
  }
}
