import { expect, test } from "bun:test"
import { connectSafari } from "../../src/cli/safari/protocol.ts"

const capabilities = { browserName: "Safari", browserVersion: "27.3", platformName: "macOS" }
const session = { sessionId: "session-1", capabilities }
const value = (value: unknown) => Response.json({ value })

function driver(reply: (command: string) => Response | Promise<Response>) {
  const requests: [string, unknown][] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const command = `${request.method} ${new URL(request.url).pathname}`
      const body = await request.text()
      requests.push([command, body ? JSON.parse(body) : null])
      return reply(command)
    },
  })
  return { endpoint: server.url.href, requests, [Symbol.asyncDispose]: () => server.stop(true) }
}

test("Safari uses a desktop Classic session for install, page commands and teardown", async () => {
  await using mock = driver((command) => {
    switch (command) {
      case "POST /session":
        return value(session)
      case "POST /session/session-1/webextension":
        return value({ extension: "com.apple.Safari.UnpackedExtensions.ABC123%20(UNSIGNED)" })
      case "GET /session/session-1/url":
        return value("about:blank")
      case "POST /session/session-1/execute/sync":
        return value({ answer: 42 })
      default:
        return value(null)
    }
  })
  await using safari = await connectSafari(mock.endpoint)
  expect(safari.version).toBe("27.3")
  const path = "/tmp/a path/拡張機能"
  const id = await safari.install(path)
  expect(id).toBe("com.apple.Safari.UnpackedExtensions.ABC123%20(UNSIGNED)")
  expect(await safari.send("GET", "/url")).toBe("about:blank")
  const script = "return { answer: arguments[0] }"
  expect(await safari.execute(script, [42])).toEqual({ answer: 42 })
  await safari.uninstall(id)
  await safari[Symbol.asyncDispose]()
  await safari[Symbol.asyncDispose]()
  await expect(safari.send("GET", "/url")).rejects.toThrow("session closed")
  expect(mock.requests).toEqual([
    [
      "POST /session",
      { capabilities: { alwaysMatch: { browserName: "Safari", platformName: "macOS" } } },
    ],
    ["POST /session/session-1/webextension", { type: "path", path }],
    ["GET /session/session-1/url", null],
    ["POST /session/session-1/execute/sync", { script, args: [42] }],
    [
      "DELETE /session/session-1/webextension/com.apple.Safari.UnpackedExtensions.ABC123%20(UNSIGNED)",
      null,
    ],
    ["DELETE /session/session-1", null],
  ])
})

test("Safari closes unsuitable sessions even when capabilities are missing", async () => {
  for (const invalid of [
    { ...capabilities, platformName: "iOS" },
    { ...capabilities, browserName: "firefox" },
    { ...capabilities, browserVersion: "26.4" },
    { ...capabilities, browserVersion: "27.private" },
    undefined,
  ]) {
    await using mock = driver((command) =>
      value(command === "POST /session" ? { ...session, capabilities: invalid } : null),
    )
    await expect(connectSafari(mock.endpoint)).rejects.toThrow("Safari 27+ on macOS required")
    expect(mock.requests.map(([command]) => command)).toEqual([
      "POST /session",
      "DELETE /session/session-1",
    ])
  }
})

test("Safari restricts commands to the local endpoint and session", async () => {
  await using invalid = driver(() => value({ sessionId: "../another", capabilities }))
  await expect(connectSafari(invalid.endpoint)).rejects.toThrow("Malformed SafariDriver session")
  expect(invalid.requests).toHaveLength(1)

  await using mock = driver((command) => value(command === "POST /session" ? session : null))
  for (const url of [`${mock.endpoint}path`, mock.endpoint.replace("127.", "user@127.")]) {
    await expect(connectSafari(url)).rejects.toThrow("local SafariDriver endpoint")
  }
  await using safari = await connectSafari(mock.endpoint)
  for (const path of ["/../another", "/%2e%2e/session", "//host", "/url?query"]) {
    await expect(safari.send("GET", path)).rejects.toThrow("command path")
  }
  await expect(safari.install("relative")).rejects.toThrow("absolute")
  for (const id of [
    ".",
    "..",
    "%2E%2E",
    "a/b",
    "a\\b",
    "a%2Fb",
    "a%5cb",
    "a?b",
    "a#b",
    "a@b",
    "a%",
    "a%ZZ",
    "a%2520(UNSIGNED)",
  ]) {
    await expect(safari.uninstall(id)).rejects.toThrow("extension ID")
  }
  expect(mock.requests).toHaveLength(1)
})

test("Safari never follows redirects, replays a lost install or leaks raw diagnostics", async () => {
  await using unrelated = driver(() => value("wrong-server"))
  for (const [reply, error] of [
    [Response.redirect(unrelated.endpoint, 307), "SafariDriver connection failed"],
    [new Response("private path"), "Malformed SafariDriver response"],
    [Response.json({ private: "page" }), "Malformed SafariDriver response"],
    [
      Response.json({ value: { message: "private" } }, { status: 500 }),
      "SafariDriver command failed (HTTP 500)",
    ],
    [value("example.id"), "Invalid Safari extension ID"],
    [value({ extension: "../private" }), "Invalid Safari extension ID"],
    [value({ extension: "a%2fprivate" }), "Invalid Safari extension ID"],
    [value({ extension: "a%2520(UNSIGNED)" }), "Invalid Safari extension ID"],
  ] as const) {
    await using mock = driver((command) => {
      if (command === "POST /session") return value(session)
      if (command === "DELETE /session/session-1") return value(null)
      return reply
    })
    await using safari = await connectSafari(mock.endpoint)
    await expect(safari.install("/private")).rejects.toThrow(new Error(error))
    expect(mock.requests.map(([command]) => command)).toEqual([
      "POST /session",
      "POST /session/session-1/webextension",
    ])
  }
  expect(unrelated.requests).toEqual([])
})

test("Safari rejects malformed deletion replies without repeating a session delete", async () => {
  await using mock = driver((command) => value(command === "POST /session" ? session : "private"))
  await using safari = await connectSafari(mock.endpoint)
  await expect(safari.uninstall("ext")).rejects.toThrow("deletion response")
  await expect(safari[Symbol.asyncDispose]()).rejects.toThrow("deletion response")
  await safari[Symbol.asyncDispose]()
  expect(mock.requests.map(([command]) => command)).toEqual([
    "POST /session",
    "DELETE /session/session-1/webextension/ext",
    "DELETE /session/session-1",
  ])
})

test("a missing extension does not count as a closed Safari session", async () => {
  await using mock = driver((command) => {
    if (command === "POST /session") return value(session)
    if (command === "DELETE /session/session-1") return value(null)
    return Response.json({ value: { error: "no such extension" } }, { status: 404 })
  })
  await using safari = await connectSafari(mock.endpoint)
  await expect(safari.uninstall("ext")).rejects.toThrow("HTTP 404")
  await safari[Symbol.asyncDispose]()
  expect(mock.requests.at(-1)).toEqual(["DELETE /session/session-1", null])
})

test("Safari waits for a late child exit on a dropped DELETE but reports a live failure", async () => {
  for (const exits of [true, false]) {
    const child = new AbortController()
    await using mock = driver((command) => {
      if (command === "POST /session") return value(session)
      void mock[Symbol.asyncDispose]()
      if (exits) setTimeout(() => child.abort(), 20)
      return value(null)
    })
    const safari = await connectSafari(mock.endpoint, child.signal)
    const closing = safari[Symbol.asyncDispose]()
    if (exits) await closing
    else await expect(closing).rejects.toThrow("SafariDriver connection failed")
    expect(child.signal.aborted).toBe(exits)
    expect(mock.requests.map(([command]) => command)).toEqual([
      "POST /session",
      "DELETE /session/session-1",
    ])
  }
})

test("Safari cancels pending requests and avoids the released port after driver exit", async () => {
  const child = new AbortController()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<Response>()
  await using mock = driver((command) => {
    if (command === "POST /session") return value(session)
    entered.resolve()
    return release.promise
  })
  await using safari = await connectSafari(mock.endpoint, child.signal)
  const install = safari.install("/extension")
  try {
    await entered.promise
    child.abort()
    await expect(install).rejects.toThrow("SafariDriver exited")
    await expect(safari.send("GET", "/url")).rejects.toThrow("SafariDriver exited")
    await safari[Symbol.asyncDispose]()
    expect(mock.requests).toHaveLength(2)
  } finally {
    release.resolve(value({ extension: "example.id" }))
  }
})
