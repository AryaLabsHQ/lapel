import { isAbsolute } from "node:path"
import { Schema } from "effect"

const isReply = Schema.is(Schema.Struct({ value: Schema.Unknown }))
const isExpired = Schema.is(
  Schema.Struct({ value: Schema.Struct({ error: Schema.Literal("invalid session id") }) }),
)
// Safari returns the extension ID as a URL segment, including the escaped
// space in its unsigned suffix. Re-encoding it would send a different ID.
const ExtensionId = Schema.String.check(Schema.isPattern(/^[\w-][\w.-]*(?:%20\(UNSIGNED\))?$/))
const isInstall = Schema.is(Schema.Struct({ extension: ExtensionId }))
const isSession = Schema.is(
  Schema.Struct({
    sessionId: Schema.String.check(Schema.isPattern(/^[\w-][\w.@-]*$/)),
    capabilities: Schema.optional(Schema.Unknown),
  }),
)
const isDesktopSafari = Schema.is(
  Schema.Struct({
    browserName: Schema.String.check(Schema.isPattern(/^safari$/i)),
    platformName: Schema.String.check(Schema.isPattern(/^mac(os)?$/i)),
    browserVersion: Schema.String.check(Schema.isPattern(/^\d+(\.\d+)*$/)),
  }),
)

type Method = "GET" | "POST" | "DELETE"

class ConnectionFailure extends Error {}

export type Safari = Awaited<ReturnType<typeof connectSafari>>

// Only the launcher supplies the endpoint and lifetime of its own child. A
// redirect or transparent replay could install the extension a second time.
export async function connectSafari(endpoint: string, lifetime?: AbortSignal) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(endpoint)?.[1]
  if (!port || Number(port) > 65535) throw new Error("Expected a local SafariDriver endpoint")
  let expired = false

  async function request(method: Method, path: string, body?: unknown) {
    if (lifetime?.aborted) throw new Error("SafariDriver exited")
    if (expired) throw new Error("SafariDriver session ended")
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
    if (!response) throw new ConnectionFailure("SafariDriver connection failed")
    if (!response.ok) {
      if (isExpired(reply)) expired = true
      throw new Error(`SafariDriver command failed (HTTP ${response.status})`)
    }
    if (!isReply(reply)) throw new Error("Malformed SafariDriver response")
    return reply.value
  }

  async function remove(path: string) {
    // Closing the last window or interrupting the process group can end the
    // session before or during cleanup. Nothing remains to delete in that case.
    if (expired || lifetime?.aborted) return
    try {
      if ((await request("DELETE", path)) !== null)
        throw new Error("Malformed SafariDriver deletion response")
    } catch (error) {
      // On Ctrl+C Apple's HTTP service can close its socket just before
      // Bun observes our driver's exit. Never retry an ambiguous DELETE.
      if (error instanceof ConnectionFailure && lifetime && !lifetime.aborted) await Bun.sleep(200)
      if (!expired && !lifetime?.aborted) throw error
    }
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
      const installed = await send("POST", "/webextension", { type: "path", path })
      if (!isInstall(installed)) throw new Error("Invalid Safari extension ID")
      return installed.extension
    },
    async uninstall(id: string) {
      if (closed) throw new Error("SafariDriver session closed")
      if (!Schema.is(ExtensionId)(id)) throw new Error("Invalid Safari extension ID")
      await remove(`${prefix}/webextension/${id}`)
    },
    async [Symbol.asyncDispose]() {
      if (closed) return
      closed = true
      await remove(prefix)
    },
  }
}
