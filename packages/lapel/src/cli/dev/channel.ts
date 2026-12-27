import { once } from "node:events"
import { lstatSync, realpathSync } from "node:fs"
import { createConnection, type Socket } from "node:net"
import { basename, dirname, join, resolve } from "node:path"
import type { TargetName } from "../../target.ts"
import { schemaVersion } from "../version.ts"
import type { Command, Status } from "./ipc.ts"

// Older dev sessions only accepted a plan when the browser loaded a new build.
export function currentSession(
  session: Partial<Record<keyof typeof Status.Type, unknown>>,
  revision: string,
) {
  return (
    session.stale === false &&
    session.source === revision &&
    (session.accepted ?? session.loaded) === revision &&
    typeof session.loaded === "string" &&
    /^[a-f0-9]{64}$/.test(session.loaded) &&
    session.built === session.loaded
  )
}

// Use a short, shared absolute path so different invocations agree even with different TMPDIRs.
// The directory doubles as an exclusive lock. Never unlink a preexisting or stale endpoint.
export function endpoint(entry: string, target: TargetName = "chrome") {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("An owner-only Unix socket is required")
  const path = join(realpathSync(dirname(resolve(entry))), basename(entry))
  const project = Bun.SHA256.hash(target === "chrome" ? path : `${target}\0${path}`, "hex")
  const root = `/tmp/lapel-${uid}-${project.slice(0, 40)}`
  return { uid, project, root, path: join(root, "dev.sock") }
}

// Only the synthesized socket directory is safe to disclose, never project paths
// or the native connection error (which can contain paths).
export function recovery(
  entry: string,
  operation: "connect" | "start" = "connect",
  target: TargetName = "chrome",
) {
  try {
    const { root } = endpoint(entry, target)
    if (!lstatSync(root, { throwIfNoEntry: false })) {
      return operation === "start"
        ? "Check that you can create private directories and Unix sockets in /tmp."
        : target === "chrome"
          ? "bun lapel dev --json"
          : `bun lapel dev --target ${target} --json`
    }
    return `Check for a running dev process. Move ${root} aside only if the process is gone and the directory is yours.`
  } catch {
    return "Check the entry directory and its permissions before starting dev."
  }
}

export class InactiveSession extends Error {}

export function readLine(socket: Socket, limit: number, timeout: number) {
  return new Promise<unknown>((resolve, reject) => {
    let line = ""
    const fail = () => {
      socket.destroy()
      reject(new Error("Invalid or incomplete session response"))
    }
    socket.setTimeout(timeout, fail)
    socket.on("error", fail)
    socket.on("close", fail)
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => {
      line += chunk
      if (line.length > limit) return fail()
      if (line.includes("\n")) {
        socket.pause()
        socket.setTimeout(0)
        try {
          resolve(JSON.parse(line))
        } catch {
          fail()
        }
      }
    })
  })
}

// Share the same private channel with the tiny inspection client. Only the host decodes
// requests and executes the command. Clients validate each command's result separately.
export async function exchange(entry: string, command: Command, target: TargetName = "chrome") {
  const { uid, project, root, path } = endpoint(entry, target)
  const directory = lstatSync(root)
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o777) !== 0o700) {
    throw new Error("Untrusted session directory")
  }
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) throw new InactiveSession()
  if (!file.isSocket() || file.uid !== uid || (file.mode & 0o777) !== 0o600) {
    throw new Error("Untrusted session endpoint")
  }
  const socket = createConnection(path)
  try {
    // Do not queue writes before connection. Only this pre-dispatch boundary
    // can establish that a missing server could not have received a test.
    const expire = () => socket.destroy(new Error("Connection timed out"))
    try {
      socket.setTimeout(5000, expire)
      await once(socket, "connect")
    } catch (cause) {
      if (
        cause instanceof Error &&
        "code" in cause &&
        (cause.code === "ENOENT" || cause.code === "ECONNREFUSED")
      )
        throw new InactiveSession()
      throw cause
    } finally {
      socket.off("timeout", expire)
    }
    const timeout =
      command.type === "chrome" || command.type === "toolbar"
        ? 120000
        : command.type === "test"
          ? 35000
          : 5000
    const response = readLine(socket, 256 * 1024, timeout)
    socket.write(`${JSON.stringify({ schemaVersion, project, command })}\n`)
    const value = await response
    if (
      !value ||
      typeof value !== "object" ||
      !("project" in value) ||
      value.project !== project ||
      !("schemaVersion" in value) ||
      value.schemaVersion !== schemaVersion ||
      Object.keys(value).length !== 3
    ) {
      throw new Error("Session identity mismatch")
    }
    if ("error" in value) return { error: value.error }
    if ("result" in value) return { result: value.result }
    throw new Error("Invalid session reply")
  } finally {
    socket.destroy()
  }
}
