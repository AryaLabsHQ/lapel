import { join } from "node:path"
import { Console, Effect, Schema } from "effect"
import { CliError } from "effect/cli"
import type { TargetName } from "../target.ts"
import { Inspection } from "./check.ts"
import { Diagnostic, DiagnosticFields, schemaVersion, validateResources } from "./protocol.ts"
import { sourceRevision } from "./revision.ts"
import { warmGraph } from "./warm.ts"

const isReport = Schema.is(Schema.Struct({ ok: Schema.Boolean }))

// Settle on the reply. A project timer can otherwise keep the finished worker alive.
export async function compileReport(
  command: "build" | "zip" | "size",
  entry: string,
  target: TargetName,
  outdir: string,
) {
  const reply = Promise.withResolvers<unknown>()
  const worker = Bun.spawn(
    [process.execPath, join(import.meta.dir, "compile-worker.ts"), command, entry, target, outdir],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ipc: reply.resolve,
      onExit: () => reply.resolve(undefined),
    },
  )
  const result = await reply.promise
  worker.kill()
  if (!isReport(result))
    throw new Diagnostic({
      code: "LAPEL_BUILD",
      phase: "build",
      target,
      message: "The build process did not return a result.",
      next: `Run bun lapel ${command} --target ${target} without --json to see the error.`,
    })
  if (result.ok) return result
  // Planning failures carry the same codes that inspect and check report.
  const planned = await projectReport("inspect", entry, undefined, target).catch(() => null)
  return planned && !planned.ok && "phase" in planned && /^(load|plan)$/.test(String(planned.phase))
    ? planned
    : result
}

// App modules run in a fresh process. Their logs and errors must not enter the machine stream.
export async function projectReport(
  command: "explain" | "inspect" | "check" | "targets",
  entry: string,
  filter?: string,
  target: TargetName = "chrome",
) {
  const reports: unknown[] = []
  const worker = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "plan-worker.ts"),
      command,
      entry,
      target,
      ...(filter === undefined ? [] : [filter]),
    ],
    {
      // Bun's default is the environment this process started with.
      env: process.env,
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
  if (
    status !== 0 ||
    reports.length !== 1 ||
    !isReport(report) ||
    !("target" in report) ||
    report.target !== target
  )
    throw new Diagnostic({
      code: "LAPEL_PLAN_WORKER",
      ...(command !== "targets" && { target }),
      phase: "plan",
      message: "The planning process did not return a result.",
      next:
        command === "targets"
          ? "Check the extension definition for module initialization side effects."
          : `Run bun lapel inspect --target ${target} locally and check for module initialization side effects.`,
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
  if (!json && ok && command === "explain")
    return Effect.promise(() => import("./explain-text.ts")).pipe(
      Effect.flatMap(({ describeExplanation }) => Console.log(describeExplanation(result))),
    )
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
export const Catalog = Schema.Struct({
  ...Inspection.fields,
  scripts: Schema.Array(BrowserEntry),
  menus: Schema.Array(
    Schema.Struct({ name: Schema.String, contexts: Schema.Array(Schema.String) }),
  ),
  popup: Schema.optionalKey(BrowserEntry),
  newTab: Schema.optionalKey(BrowserEntry),
  worker: Schema.optionalKey(BrowserEntry),
  compute: Schema.optionalKey(Schema.Array(BrowserEntry)),
  manifest: Schema.JsonObject,
})

export async function validatedCatalog(
  entry: string,
  { dev, target }: { dev: boolean; target: TargetName },
) {
  const cached = dev ? await warmGraph(entry, undefined, target) : undefined
  const result =
    cached &&
    Schema.is(Catalog)(cached) &&
    cached.target === target &&
    cached.revision === sourceRevision(entry)
      ? cached
      : await projectReport("inspect", entry, undefined, target)
  if (!result.ok) throw new Diagnostic(Schema.decodeUnknownSync(DiagnosticFields)(result))
  const catalog = Schema.decodeUnknownSync(Catalog)(result)
  validateResources(catalog.nodes, catalog.tests, target)
  return catalog
}
