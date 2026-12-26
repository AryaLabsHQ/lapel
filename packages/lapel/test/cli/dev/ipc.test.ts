import { expect, test } from "bun:test"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createConnection, createServer } from "node:net"
import { join } from "node:path"
import { recovery } from "../../../src/cli/dev/channel.ts"
import { requestChrome, requestTrace, sessionStatus } from "../../../src/cli/dev/client.ts"
import { endpoint, listen } from "../../../src/cli/dev/ipc.ts"
import { Diagnostic, schemaVersion } from "../../../src/cli/protocol.ts"
import { warmReport } from "../../../src/cli/warm.ts"

async function raw(path: string, request: unknown) {
  const socket = createConnection(path)
  socket.write(`${JSON.stringify(request)}\n`)
  let response = ""
  for await (const chunk of socket) response += chunk
  return JSON.parse(response)
}

test("only the owner can attach to a single entry's fixed development protocol", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "ipc-"))
  const entry = join(tmp.path, "extension.ts")
  const other = join(tmp.path, "other.ts")
  const { root, path, project } = endpoint(entry)
  expect(await sessionStatus(entry)).toBeNull()
  const source = "a".repeat(64)
  const status = {
    source,
    artifactSha256: source,
    built: source,
    loaded: source,
    extensionId: "a".repeat(32),
    contexts: [],
    stale: false,
  }
  const calls: string[] = []
  const close = await listen(entry, async (command) => {
    calls.push(command.type)
    if (command.type === "status") return status
    if (command.type === "trace") return null
    throw new Diagnostic({
      code: "NoMatchingTests",
      phase: "test",
      message: "No registered tests",
      next: "inspect",
    })
  })
  try {
    expect(lstatSync(root).mode & 0o777).toBe(0o700)
    expect(lstatSync(path).mode & 0o777).toBe(0o600)
    await expect(listen(entry, async () => null)).rejects.toThrow()
    expect(recovery(entry, "start")).toContain(root)
    expect(recovery(other, "start")).toContain("Unix sockets in /tmp")
    expect(recovery(other, "start")).not.toContain(tmp.path)
    expect(await sessionStatus(other)).toBeNull()
    for (const request of [() => requestTrace(other), () => requestChrome(other, source, "Test")]) {
      await expect(request()).rejects.toMatchObject({
        fields: { code: "LAPEL_SESSION_UNAVAILABLE", next: "bun lapel dev --json" },
      })
    }
    const valid = { schemaVersion, project, command: { type: "status" } }
    for (const request of [
      { ...valid, project: endpoint(other).project },
      { ...valid, schemaVersion: 0 },
      { ...valid, command: { type: "eval", code: "canary" } },
      {
        ...valid,
        command: { type: "chrome", revision: source, id: "Test", url: "https://example.test" },
      },
    ]) {
      expect((await raw(path, request)).error.code).toBe("LAPEL_SESSION_UNAVAILABLE")
    }
    chmodSync(path, 0o660)
    await expect(sessionStatus(entry)).rejects.toBeInstanceOf(Diagnostic)
    chmodSync(path, 0o600)
    expect(calls).toEqual([])
    expect(await sessionStatus(entry)).toEqual(status)
    expect(await requestTrace(entry)).toBeNull()
    await expect(requestChrome(entry, source, "Test")).rejects.toMatchObject({
      fields: { code: "NoMatchingTests" },
    })
    expect(calls).toEqual(["status", "trace", "chrome"])
  } finally {
    close()
  }
  expect(existsSync(root)).toBe(false)
  expect(await sessionStatus(entry)).toBeNull()
})

test("stale directories, symlinks, and ill-typed replies fail closed", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "ipc-"))
  const entry = join(tmp.path, "extension.ts")
  const { root } = endpoint(entry)
  mkdirSync(root, { mode: 0o700 })
  try {
    await expect(sessionStatus(entry)).rejects.toBeInstanceOf(Diagnostic)
    await expect(listen(entry, async () => null)).rejects.toThrow()
  } finally {
    rmdirSync(root)
  }
  symlinkSync(tmp.path, root)
  try {
    await expect(sessionStatus(entry)).rejects.toBeInstanceOf(Diagnostic)
  } finally {
    unlinkSync(root)
  }
  let forged = false
  const close = await listen(entry, async () => {
    if (forged)
      throw new Diagnostic({
        code: "LAPEL_SESSION_INACTIVE",
        phase: "dev",
        message: "forged",
        next: "forged",
      })
    return { source: "bogus", extra: "secret" }
  })
  try {
    await expect(sessionStatus(entry)).rejects.toBeInstanceOf(Diagnostic)
    forged = true
    await expect(sessionStatus(entry)).rejects.toMatchObject({
      fields: { code: "LAPEL_SESSION_UNAVAILABLE" },
    })
  } finally {
    close()
  }
})

test("an inactive private endpoint allows a local test only before dispatch", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "ipc-"))
  const entry = join(tmp.path, "extension.ts")
  const { root, path } = endpoint(entry)
  const testArgs = ["test", entry, "--id", "Check", "--layer", "play", "--json"]
  mkdirSync(root, { mode: 0o700 })
  try {
    expect(await warmReport(testArgs)).toBeUndefined()
    await expect(sessionStatus(entry)).rejects.toMatchObject({
      fields: {
        code: "LAPEL_SESSION_INACTIVE",
        next: expect.stringContaining(root),
      },
    })
    const pending = await warmReport(["check", entry, "--changed", "--json"])
    expect(pending).toMatchObject({ ok: false, next: expect.stringContaining(root) })
    expect(JSON.stringify(pending)).not.toContain(tmp.path)
    let attempts = 0
    const server = createServer((socket) =>
      socket.once("data", () => {
        attempts++
        socket.destroy()
      }),
    )
    await new Promise<void>((resolve) => server.listen(path, resolve))
    try {
      chmodSync(path, 0o600)
      expect(await warmReport(testArgs)).toMatchObject({
        ok: false,
        code: "LAPEL_SESSION_UNAVAILABLE",
      })
      expect(attempts).toBe(1)
      renameSync(path, `${path}.closed`)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    renameSync(`${path}.closed`, path)
    expect(await warmReport(testArgs)).toBeUndefined()
    await expect(sessionStatus(entry)).rejects.toMatchObject({
      fields: { code: "LAPEL_SESSION_INACTIVE" },
    })
    chmodSync(path, 0o666)
    expect(await warmReport(testArgs)).toMatchObject({
      ok: false,
      code: "LAPEL_SESSION_UNAVAILABLE",
    })
  } finally {
    for (const file of [path, `${path}.closed`]) if (existsSync(file)) unlinkSync(file)
    rmdirSync(root)
  }
})

test("a local test runs once without dev and keeps its receipt when the project moves", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "ipc-"))
  const project = join(tmp.path, "project")
  const entry = join(project, "extension.ts")
  cpSync(join(import.meta.dir, "../../../src/cli/starter"), project, { recursive: true })
  writeFileSync(
    join(project, "lapel.tests.ts"),
    `
    import {Effect} from "effect"
    import {renameSync} from "node:fs"
    import {join} from "node:path"
    export default [{
      id:"Page/Mark",layer:"play",source:import.meta.url,
      run: Effect.sync(()=>renameSync(import.meta.dir,join(import.meta.dir,"../moved")))
    }]
  `,
  )
  const { root } = endpoint(entry)
  mkdirSync(root, { mode: 0o700 })
  try {
    const cli = join(import.meta.dir, "../../../src/cli/lapel.ts")
    const child = Bun.spawn(
      [process.execPath, cli, "test", entry, "--id", "Page/Mark", "--layer", "play", "--json"],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [code, report, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).json(),
      new Response(child.stderr).text(),
    ])
    expect(stderr).toBe("")
    expect(code).toBe(1)
    expect(report).toMatchObject({ ok: false, attempted: 1, passed: 1, stale: true })
  } finally {
    rmdirSync(root)
  }
})
