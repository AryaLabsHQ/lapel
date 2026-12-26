import { lstatSync, realpathSync } from "node:fs"
import { createConnection, type Socket } from "node:net"
import { basename, dirname, join, resolve } from "node:path"
import { schemaVersion } from "../version.ts"
import type { Command } from "./ipc.ts"

// Use a short, shared absolute path so different invocations agree even with different TMPDIRs.
// The directory doubles as an exclusive lock. Never unlink a preexisting or stale endpoint.
export function endpoint(entry: string) {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("An owner-only Unix socket is required")
  const project = Bun.SHA256.hash(
    join(realpathSync(dirname(resolve(entry))), basename(entry)),
    "hex",
  )
  const root = `/tmp/lapel-${uid}-${project.slice(0, 40)}`
  return { uid, project, root, path: join(root, "dev.sock") }
}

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
export async function exchange(entry: string, command: Command) {
  const { uid, project, root, path } = endpoint(entry)
  const directory = lstatSync(root)
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o777) !== 0o700) {
    throw new Error("Untrusted session directory")
  }
  const file = lstatSync(path)
  if (!file.isSocket() || file.uid !== uid || (file.mode & 0o777) !== 0o600) {
    throw new Error("Untrusted session endpoint")
  }
  const socket = createConnection(path)
  try {
    const timeout = command.type === "chrome" ? 120000 : command.type === "test" ? 35000 : 5000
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
