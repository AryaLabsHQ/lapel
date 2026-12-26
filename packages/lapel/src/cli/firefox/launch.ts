import { existsSync, realpathSync, writeFileSync } from "node:fs"
import { mkdtempDisposable } from "node:fs/promises"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { Schema } from "effect"
import { openDisplay } from "../native-display.ts"
import { connect } from "./bidi.ts"

const Session = Schema.Struct({
  capabilities: Schema.Struct({
    browserName: Schema.Literal("firefox"),
    browserVersion: Schema.String,
    "moz:profile": Schema.String,
  }),
})

// Privileged browser UI access is strictly for the disposable Linux runner.
// In particular, DISPLAY alone never grants native input or chrome-scope access.
export function nativeFirefox() {
  return (
    process.platform === "linux" &&
    process.env.LAPEL_FIREFOX_NATIVE === "1" &&
    existsSync("/.dockerenv") &&
    Object.values(networkInterfaces())
      .flat()
      .every((address) => address?.internal === true)
  )
}

async function lines(stream: ReadableStream<Uint8Array>, read: (line: string) => void) {
  const decoder = new TextDecoder()
  let rest = ""
  for await (const chunk of stream) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n")
    rest = parts.pop()?.slice(-4096) ?? ""
    for (const part of parts) read(part)
  }
}

async function endpoint(stream: ReadableStream<Uint8Array>) {
  const ready = Promise.withResolvers<string>()
  const timer = setTimeout(
    () => ready.reject(new Error("Firefox did not start WebDriver BiDi")),
    15000,
  )
  // Drain continuously without forwarding extension or page output to the CLI.
  lines(stream, (line) => {
    const url = /^WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)\s*$/.exec(line)?.[1]
    if (url) ready.resolve(`${url}/session`)
  }).then(() => ready.reject(new Error("Firefox exited during startup")), ready.reject)
  try {
    return await ready.promise
  } finally {
    clearTimeout(timer)
  }
}

export type Firefox = Awaited<ReturnType<typeof launchFirefox>>

export async function launchFirefox(
  id: string,
  headless: boolean,
  native: boolean,
  trace?: (line: string) => void,
) {
  const path = process.env.LAPEL_FIREFOX_EXECUTABLE_PATH || Bun.which("firefox")
  if (!path) throw new Error("Install Firefox 153+ or set LAPEL_FIREFOX_EXECUTABLE_PATH.")
  if (native && !nativeFirefox())
    throw new Error("Native Firefox tests require the isolated Docker runner.")
  const resources = new AsyncDisposableStack()
  try {
    const display = native ? resources.use(await openDisplay()) : undefined
    const profile = realpathSync(
      resources.use(await mkdtempDisposable(join(tmpdir(), "lapel-firefox-"))).path,
    )
    const uuid = crypto.randomUUID()
    const prefs = {
      "browser.aboutwelcome.enabled": false,
      "browser.shell.checkDefaultBrowser": false,
      "browser.startup.page": 0,
      ...(display && { "ui.prefersReducedMotion": 1 }),
      "extensions.webextensions.uuids": JSON.stringify({ [id]: uuid }),
      "devtools.console.stdout.content": !!trace,
    }
    writeFileSync(
      join(profile, "user.js"),
      Object.entries(prefs)
        .map(([key, value]) => `user_pref(${JSON.stringify(key)},${JSON.stringify(value)});`)
        .join("\n"),
    )
    const child = Bun.spawn(
      [
        path,
        "--no-remote",
        "--profile",
        profile,
        "--remote-debugging-port",
        "0",
        ...(headless && !display ? ["--headless"] : []),
        "about:blank",
      ],
      {
        env: display
          ? { ...display.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" }
          : { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: undefined },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const output = lines(child.stdout, trace ?? (() => {}))
    resources.defer(async () => {
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }, 3000)
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        await child.exited
        await output
      } finally {
        clearTimeout(force)
      }
    })
    const connection = await connect(await endpoint(child.stderr))
    resources.defer(() => connection.close())
    const { capabilities } = Schema.decodeUnknownSync(Session)(
      await connection.send("session.new", { capabilities: {} }),
    )
    if (realpathSync(capabilities["moz:profile"]) !== profile)
      throw new Error("Firefox did not use the isolated profile")
    const version = capabilities.browserVersion
    if (!/^\d+\./.test(version) || Number.parseInt(version, 10) < 153)
      throw new Error(`Firefox 153+ required, found ${version}`)
    return {
      display,
      profile,
      version,
      origin: `moz-extension://${uuid}`,
      send: connection.send,
      evaluate: connection.evaluate,
      closed: connection.closed,
      [Symbol.asyncDispose]: () => resources.disposeAsync(),
    }
  } catch (cause) {
    await resources.disposeAsync()
    throw cause
  }
}
