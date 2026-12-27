import { chmodSync, lstatSync, mkdirSync, rmdirSync, unlinkSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import * as Schema from "effect/Schema"
import type { TargetName } from "../../target.ts"
import { localLayers } from "../../testing.ts"
import { Diagnostic, DiagnosticFields, schemaVersion } from "../protocol.ts"
import { Revision, TraceContext } from "../trace-protocol.ts"
import { endpoint, exchange, InactiveSession, readLine, recovery } from "./channel.ts"

export { endpoint } from "./channel.ts"

const Request = Schema.Struct({
  schemaVersion: Schema.Literal(schemaVersion),
  project: Schema.String,
  command: Schema.Union([
    Schema.Struct({ type: Schema.Literal("status") }),
    Schema.Struct({ type: Schema.Literal("trace") }),
    Schema.Struct({ type: Schema.Literal("check") }),
    Schema.Struct({ type: Schema.Literal("inspect"), id: Schema.optionalKey(Schema.String) }),
    Schema.Struct({
      type: Schema.Literal("test"),
      id: Schema.String,
      layer: Schema.Literals(localLayers),
    }),
    Schema.Struct({
      type: Schema.Literals(["chrome", "toolbar"]),
      revision: Revision,
      id: Schema.String,
    }),
  ]),
})
export type Command = typeof Request.Type.command
const decodeRequest = Schema.decodeUnknownSync(Request, { onExcessProperty: "error" })

export const Status = Schema.Struct({
  source: Schema.NullOr(Revision),
  built: Schema.NullOr(Revision),
  loaded: Schema.NullOr(Revision),
  accepted: Schema.optionalKey(Revision),
  extensionId: Schema.NullOr(Schema.String),
  artifactSha256: Schema.NullOr(Revision),
  stale: Schema.Boolean,
  contexts: Schema.Array(TraceContext),
})

export function sessionError(
  target: TargetName,
  code: string,
  message: string,
  next = `bun lapel check --target ${target} --changed --json`,
) {
  return new Diagnostic({
    code: `LAPEL_SESSION_${code}`,
    target,
    phase: "dev",
    message,
    next,
  })
}

function unavailable(entry: string, target: TargetName) {
  return sessionError(
    target,
    "UNAVAILABLE",
    "No trusted development session is available for this project.",
    recovery(entry, "connect", target),
  )
}

export async function listen(
  entry: string,
  run: (command: Command) => Promise<unknown>,
  target: TargetName = "chrome",
) {
  const { root, path, project } = endpoint(entry, target)
  mkdirSync(root, { mode: 0o700 })
  const sockets = new Set<Socket>()
  const server = createServer(async (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    try {
      const request = decodeRequest(await readLine(socket, 4096, 2000))
      if (request.project !== project) throw unavailable(entry, target)
      const result = await run(request.command)
      socket.end(`${JSON.stringify({ schemaVersion, project, result })}\n`)
    } catch (cause) {
      const error = cause instanceof Diagnostic ? cause.fields : unavailable(entry, target).fields
      socket.end(`${JSON.stringify({ schemaVersion, project, error })}\n`)
    }
  })
  const close = () => {
    for (const socket of sockets) socket.destroy()
    server.close()
    if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path)
    rmdirSync(root)
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(path, resolve)
    })
    chmodSync(path, 0o600)
    return close
  } catch (cause) {
    close()
    throw cause
  }
}

export async function request<T>(
  entry: string,
  command: Command,
  schema: Schema.Decoder<T>,
  target: TargetName = "chrome",
): Promise<T> {
  try {
    const value = await exchange(entry, command, target)
    const strict = { onExcessProperty: "error" } as const
    if ("error" in value) {
      // Only a local connection failure can establish an inactive endpoint.
      if (command.type === "status") throw unavailable(entry, target)
      throw new Diagnostic(Schema.decodeUnknownSync(DiagnosticFields, strict)(value.error))
    }
    return Schema.decodeUnknownSync(schema, strict)(value.result)
  } catch (cause) {
    if (cause instanceof InactiveSession)
      throw sessionError(
        target,
        "INACTIVE",
        "The private socket is missing or refused the connection.",
        recovery(entry, "connect", target),
      )
    if (cause instanceof Diagnostic) throw cause
    throw unavailable(entry, target)
  }
}
