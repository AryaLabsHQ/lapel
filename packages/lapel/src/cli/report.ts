import { join } from "node:path"
import { Console, Effect, Schema } from "effect"
import { CliError } from "effect/cli"
import {
  Diagnostic,
  DiagnosticFields,
  schemaVersion,
  TestRef,
  validateResources,
} from "./protocol.ts"
import { sourceRevision } from "./revision.ts"
import { warmGraph } from "./warm.ts"

const isReport = Schema.is(Schema.Struct({ ok: Schema.Boolean }))

// App modules run in a fresh process. Their logs and errors must not enter the machine stream.
export async function projectReport(command: "inspect" | "check", entry: string, filter?: string) {
  const reports: unknown[] = []
  const worker = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "plan-worker.ts"),
      command,
      entry,
      ...(filter === undefined ? [] : [filter]),
    ],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 30_000,
      ipc(value) {
        reports.push(value)
      },
    },
  )
  const status = await worker.exited
  const [report] = reports
  if (status !== 0 || reports.length !== 1 || !isReport(report))
    throw new Diagnostic({
      code: "LAPEL_PLAN_WORKER",
      phase: "plan",
      message: "The planning process did not return a result.",
      next: "Run bun lapel inspect locally and check for module initialization side effects.",
    })
  return report
}

export function failure(cause: unknown) {
  if (cause instanceof CliError.UserError) return failure(cause.cause)
  if (cause instanceof Diagnostic) return cause.fields
  if (CliError.isCliError(cause))
    return {
      code: "LAPEL_ARGUMENTS",
      phase: "parse",
      message: "Invalid command or arguments.",
      next: "bun lapel --help",
    }
  return {
    code: "LAPEL_COMMAND",
    phase: "cli",
    message: "The command did not complete.",
    next: "Check the project configuration and command help.",
  }
}

export function emit(command: string, json: boolean, result: object) {
  const ok = !isReport(result) || result.ok
  if (!ok) process.exitCode = 1
  return Console.log(JSON.stringify({ ...result, schemaVersion, command, ok }, null, json ? 0 : 2))
}

export function report(command: string, json: boolean, run: () => Promise<object>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => new CliError.UserError({ cause }),
  }).pipe(Effect.flatMap((result) => emit(command, json, result)))
}

export function required(flag: string) {
  return new Diagnostic({
    code: "LAPEL_ARGUMENTS",
    phase: "parse",
    message: `Expected ${flag}.`,
    next: "bun lapel --help",
  })
}

const BrowserEntry = Schema.Struct({ entry: Schema.NonEmptyString })
const Catalog = Schema.Struct({
  scripts: Schema.Array(BrowserEntry),
  popup: Schema.optionalKey(BrowserEntry),
  nodes: Schema.Array(Schema.Struct({ id: Schema.String })),
  tests: Schema.Array(TestRef),
  revision: Schema.String,
})

export async function validatedCatalog(entry: string, options?: { dev: boolean }) {
  const cached = options?.dev ? await warmGraph(entry) : undefined
  const result =
    cached && Schema.is(Catalog)(cached) && cached.revision === sourceRevision(entry)
      ? cached
      : await projectReport("inspect", entry)
  if (!result.ok) throw new Diagnostic(Schema.decodeUnknownSync(DiagnosticFields)(result))
  const { nodes, tests, revision, scripts, popup } = Schema.decodeUnknownSync(Catalog)(result)
  validateResources(nodes, tests)
  const browserEntries = scripts.map((script) => script.entry)
  if (popup) browserEntries.push(popup.entry)
  return { tests, revision, browserEntries }
}
