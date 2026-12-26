import { chmodSync, lstatSync, mkdirSync, rmdirSync, unlinkSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import * as Schema from "effect/Schema"
import { Diagnostic, DiagnosticFields, schemaVersion } from "../protocol.ts"
import { Revision, TraceContext } from "../trace-protocol.ts"
import { endpoint, exchange, readLine } from "./channel.ts"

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
      layer: Schema.Literals(["story", "scene", "play"]),
    }),
    Schema.Struct({ type: Schema.Literal("chrome"), revision: Revision, id: Schema.String }),
  ]),
})
export type Command = typeof Request.Type.command
const decodeRequest = Schema.decodeUnknownSync(Request, { onExcessProperty: "error" })

export const Status = Schema.Struct({
  source: Revision,
  built: Schema.NullOr(Revision),
  loaded: Schema.NullOr(Revision),
  extensionId: Schema.NullOr(Schema.String),
  artifactSha256: Schema.NullOr(Revision),
  stale: Schema.Boolean,
  contexts: Schema.Array(TraceContext),
})

export function sessionError(code: string, message: string) {
  return new Diagnostic({
    code: `LAPEL_SESSION_${code}`,
    phase: "dev",
    message,
    next: "bun lapel dev --json",
  })
}

function unavailable() {
  return sessionError(
    "UNAVAILABLE",
    "No trusted development session is available for this project.",
  )
}

export async function listen(entry: string, run: (command: Command) => Promise<unknown>) {
  const { root, path, project } = endpoint(entry)
  mkdirSync(root, { mode: 0o700 })
  const sockets = new Set<Socket>()
  const server = createServer(async (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    try {
      const request = decodeRequest(await readLine(socket, 4096, 2000))
      if (request.project !== project) throw unavailable()
      const result = await run(request.command)
      socket.end(`${JSON.stringify({ schemaVersion, project, result })}\n`)
    } catch (cause) {
      const error = cause instanceof Diagnostic ? cause.fields : unavailable().fields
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
): Promise<T> {
  try {
    const value = await exchange(entry, command)
    const strict = { onExcessProperty: "error" } as const
    if ("error" in value)
      throw new Diagnostic(Schema.decodeUnknownSync(DiagnosticFields, strict)(value.error))
    return Schema.decodeUnknownSync(schema, strict)(value.result)
  } catch (cause) {
    if (cause instanceof Diagnostic) throw cause
    throw unavailable()
  }
}
