import { expect, test } from "bun:test"
import { mkdtempDisposableSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safariSession } from "../../src/cli/browser-safari.ts"
import { receiptGrade, receiptStatus } from "../../src/cli/proof.ts"
import { safariDev } from "../../src/cli/safari/dev.ts"
import { openSafari } from "../../src/cli/safari/extension.ts"
import { connectDriver, ownsSafariPort } from "../../src/cli/safari/launch.ts"
import { connectSafari } from "../../src/cli/safari/protocol.ts"
import { runTests } from "../../src/cli/tests.ts"
import { traceBuffer } from "../../src/cli/trace.ts"

function driver(fail?: "install" | "uninstall" | "expired" | "delete") {
  const requests: string[] = []
  const paths: string[] = []
  const lifetime = new AbortController()
  const closed = Promise.withResolvers<void>()
  function exit() {
    lifetime.abort()
    closed.resolve()
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      const command = `${request.method} ${path}`
      requests.push(command)
      switch (command) {
        case "POST /session":
          return Response.json({
            value: {
              sessionId: "own",
              capabilities: {
                platformName: "macOS",
                browserName: "Safari",
                browserVersion: "27.2",
              },
            },
          })
        case "POST /session/own/webextension":
          paths.push((await request.json()).path)
          if (fail === "install" && paths.length > 1) return new Response(null, { status: 500 })
          return Response.json({ value: { extension: `extension-${paths.length}` } })
        case "DELETE /session/own/webextension/extension-1":
        case "DELETE /session/own/webextension/extension-2":
          if (fail === "expired")
            return Response.json({ value: { error: "invalid session id" } }, { status: 404 })
          if (fail === "uninstall") return new Response(null, { status: 500 })
          return Response.json({ value: null })
        case "DELETE /session/own":
          if (fail === "delete" || fail === "install") return new Response(null, { status: 500 })
          return Response.json({ value: null })
        default:
          return new Response(null, { status: 404 })
      }
    },
  })
  return {
    requests,
    paths,
    exit,
    async launch() {
      const safari = await connectSafari(server.url.href, lifetime.signal)
      return {
        safari,
        closed: closed.promise,
        async [Symbol.asyncDispose]() {
          try {
            await safari[Symbol.asyncDispose]()
          } finally {
            exit()
          }
        },
      }
    },
    [Symbol.asyncDispose]: () => server.stop(true),
  }
}

test("Safari startup guidance covers ordinary windows restored at login", async () => {
  await expect(
    openSafari(async () => {
      throw new Error("private WebDriver log")
    }),
  ).rejects.toMatchObject({
    fields: {
      code: "LAPEL_DRIVER_UNAVAILABLE",
      status: "blocked",
      target: "safari",
      next: expect.stringContaining("save your work and quit Safari yourself"),
    },
  })
})

test("Safari dev does not contact a released port after the driver exits", async () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "lapel-safari-"))
  await using stub = driver()
  const session = await safariDev(traceBuffer(), stub.launch)
  try {
    await session.loader.install(tmp.path)
    stub.exit()
    await session.closed
  } finally {
    await session[Symbol.asyncDispose]()
  }
  expect(stub.requests).toEqual(["POST /session", "POST /session/own/webextension"])
})

test("closing the last window during teardown needs no second delete", async () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "lapel-safari-"))
  await using stub = driver("expired")
  const session = await safariSession(tmp.path, stub.launch)
  await session[Symbol.asyncDispose]()
  expect(stub.requests).toEqual([
    "POST /session",
    "POST /session/own/webextension",
    "DELETE /session/own/webextension/extension-1",
  ])
})

test("an unexpected Safari session removal failure reports driver teardown", async () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "lapel-safari-"))
  await using stub = driver("delete")
  const session = await safariSession(tmp.path, stub.launch)
  await expect(session[Symbol.asyncDispose]()).rejects.toMatchObject({
    fields: { code: "LAPEL_SAFARI_TEARDOWN", phase: "safari", target: "safari" },
  })
  expect(stub.requests.at(-1)).toBe("DELETE /session/own")
})

test("Safari dev unloads the accepted ID and teardown removes only the new ID", async () => {
  using first = mkdtempDisposableSync(join(tmpdir(), "lapel-safari-"))
  using second = mkdtempDisposableSync(join(tmpdir(), "lapel-safari-"))
  await using stub = driver()
  const session = await safariDev(traceBuffer(), stub.launch)
  try {
    expect(await session.loader.install(first.path)).toBe("extension-1")
    expect(await session.loader.install(second.path)).toBe("extension-2")
    expect(stub.paths).toEqual([realpathSync(first.path), realpathSync(second.path)])
  } finally {
    await session[Symbol.asyncDispose]()
  }
  expect(stub.requests).toEqual([
    "POST /session",
    "POST /session/own/webextension",
    "DELETE /session/own/webextension/extension-1",
    "POST /session/own/webextension",
    "DELETE /session/own/webextension/extension-2",
    "DELETE /session/own",
  ])
})

test("the installed Safari build never earns a native or popup receipt from WebDriver", async () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "lapel-safari-"))
  await using stub = driver()
  await using session = await safariSession(tmp.path, stub.launch)
  expect(session).toMatchObject({ target: "safari", version: "27.2", native: false })
  for (const service of ["popup", "menu", "keyboard"]) {
    const revision = "a".repeat(64)
    const entry = join(tmp.path, "extension.ts")
    const test = { id: "Trigger", name: "Copy", layer: "browser", file: entry, uses: [service] }
    const tests = [test]
    const receipt = await runTests({ ...test, revision, entry, tests, session })
    expect(receiptStatus(receipt, tests, revision)).toBe("blocked")
    expect(receiptGrade(receipt)).toBe("not-run")
    await expect(
      runTests({ ...test, revision, entry, tests, session, target: "chrome" }),
    ).rejects.toMatchObject({
      fields: { code: "InvalidTestCatalog" },
    })
    expect(receipt.scenarios).toEqual([
      { name: "Copy", status: "blocked", failedStep: "native", steps: [] },
    ])
  }
  expect(stub.requests).toEqual(["POST /session", "POST /session/own/webextension"])
})

test("Safari reports unsupported toolbar automation without requesting a development session", async () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "lapel-safari-"))
  const entry = join(tmp.path, "extension.ts")
  const test = { id: "Panel/Copy", layer: "toolbar", file: entry }
  await expect(
    runTests({ ...test, revision: "a".repeat(64), entry, tests: [test], target: "safari" }),
  ).rejects.toMatchObject({
    fields: { code: "LAPEL_SAFARI_TOOLBAR", target: "safari", status: "blocked" },
  })
})

test.each(["install", "uninstall"] as const)(
  "Safari ends the session after an ambiguous %s without repeating a mutation",
  async (failure) => {
    using tmp = mkdtempDisposableSync(join(tmpdir(), "lapel-safari-"))
    await using stub = driver(failure)
    const extension = await openSafari(stub.launch)
    try {
      await extension.install(tmp.path)
      await expect(extension.install(tmp.path)).rejects.toMatchObject({
        fields: { code: "LAPEL_SAFARI_INSTALL" },
      })
      await expect(extension.install(tmp.path)).rejects.toThrow("session closed")
    } finally {
      await extension[Symbol.asyncDispose]()
    }
    expect(stub.requests).toEqual([
      "POST /session",
      "POST /session/own/webextension",
      "DELETE /session/own/webextension/extension-1",
      ...(failure === "install" ? ["POST /session/own/webextension"] : []),
      "DELETE /session/own",
    ])
  },
)

test("only the owned child or the user's Apple HTTP service can host the selected port", () => {
  const service =
    "/System/Library/PrivateFrameworks/WebDriver.framework/Versions/A/XPCServices/com.apple.WebDriver.HTTPService.xpc/Contents/MacOS/com.apple.WebDriver.HTTPService"
  const report = "p42\nu501\nf4\nn127.0.0.1:49159\nf5\nn[::1]:49159\n"
  function accepted(fields: string, identity = `  501 ${service}\n`) {
    return ownsSafariPort(fields, 49159, 19, 501, (pid) => {
      expect(pid).toBe("42")
      return identity
    })
  }
  expect(accepted(report)).toBe(true)
  expect(accepted(report.replace("p42", "p19"))).toBe(true)
  expect(accepted(report.replace("u501", "u502"))).toBe(false)
  expect(accepted(report.replace("49159", "49160"))).toBe(false)
  expect(accepted(report.replace("127.0.0.1", "*"))).toBe(false)
  expect(accepted(`${report}p22\nu501\nf4\nn127.0.0.1:49159\n`)).toBe(false)
  expect(accepted(report, `  502 ${service}`)).toBe(false)
  expect(accepted(report, "501 /tmp/com.apple.WebDriver.HTTPService")).toBe(false)
  expect(accepted(report, `501 ${service}.copy`)).toBe(false)
  expect(accepted(report, "")).toBe(false)
})

test.if(process.platform === "darwin")(
  "a port occupied by another listener receives no SafariDriver commands",
  async () => {
    const requests: string[] = []
    await using existing = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(request.method)
        return new Response("still here")
      },
    })
    const before = process.listenerCount("exit")
    const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(200)"])
    await expect(connectDriver(child, Number(existing.port))).rejects.toThrow("exited")
    expect(process.listenerCount("exit")).toBe(before)
    expect(requests).toEqual([])
    expect(await (await fetch(existing.url, { proxy: false })).text()).toBe("still here")
  },
)

test.if(process.platform === "darwin")(
  "the owned driver child accepts one session and exits on disposal",
  async () => {
    const before = process.listenerCount("exit")
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const path = new URL(request.url).pathname
          if (path === "/session" && request.method === "POST")
            return Response.json({ value: {
              sessionId: "owned",
              capabilities: { browserName: "Safari", browserVersion: "27.0", platformName: "macOS" }
            } })
          if (path === "/session/owned" && request.method === "DELETE")
            return Response.json({value:null})
          return new Response(null, {status:404})
        }
      })
      console.log(server.port)
    `,
      ],
      { stdout: "pipe", timeout: 5000 },
    )
    try {
      const chunk = await child.stdout.getReader().read()
      const port = Number(new TextDecoder().decode(chunk.value))
      const driver = await connectDriver(child, port)
      try {
        expect(driver.safari.version).toBe("27.0")
      } finally {
        await driver[Symbol.asyncDispose]()
      }
      await driver.closed
      expect(process.listenerCount("exit")).toBe(before)
      expect(child.signalCode).toBe("SIGTERM")
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await child.exited
    }
  },
)

test.if(process.platform === "darwin")(
  "an interrupted CLI stops its owned driver even when the session cannot unwind",
  async () => {
    // Inherit the CLI's stderr pipe so the test can see the child's own receipt.
    // The independent deadline also bounds the child's lifetime if cleanup regresses.
    const stub = `
      process.on("SIGTERM", () => { console.error("stopped"); process.exit(0) })
      setTimeout(() => { console.error("orphaned"); process.exit(1) }, 3000)
      console.log(Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => Response.json({value: {
          sessionId: "owned",
          capabilities: {browserName:"Safari", browserVersion:"27.0", platformName:"macOS"}
        }})
      }).port)
    `
    const cli = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { connectDriver } from ${JSON.stringify(import.meta.resolve("../../src/cli/safari/launch.ts"))}
      const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(stub)}], {
        stdout: "pipe", stderr: "inherit"
      })
      const chunk = await child.stdout.getReader().read()
      await connectDriver(child, Number(new TextDecoder().decode(chunk.value)))
      process.exit(23)
    `,
      ],
      { stdout: "ignore", stderr: "pipe", timeout: 4000 },
    )
    const [code, receipt] = await Promise.all([cli.exited, new Response(cli.stderr).text()])
    expect(code).toBe(23)
    expect(receipt.trim()).toBe("stopped")
  },
)
