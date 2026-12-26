import { expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { requestChrome, requestTrace, sessionStatus } from "../../../src/cli/dev/client.ts"
import { endpoint, listen } from "../../../src/cli/dev/ipc.ts"
import { Diagnostic, schemaVersion } from "../../../src/cli/protocol.ts"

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
    expect(await sessionStatus(other)).toBeNull()
    await expect(requestTrace(other)).rejects.toBeInstanceOf(Diagnostic)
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
  const close = await listen(entry, async () => ({ source: "bogus", extra: "secret" }))
  try {
    await expect(sessionStatus(entry)).rejects.toBeInstanceOf(Diagnostic)
  } finally {
    close()
  }
})
