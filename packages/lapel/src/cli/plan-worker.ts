import { basename, dirname, isAbsolute, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { Cause, Effect, Exit, Schema } from "effect"
import { PlanError, plan } from "../plan.ts"
import { check } from "./check.ts"
import { sessionStatus } from "./dev/client.ts"
import { inspect } from "./discovery.ts"
import { load } from "./load.ts"
import { Diagnostic, DiagnosticFields } from "./protocol.ts"
import { assertInputs, snapshot, sourceRevision } from "./revision.ts"
import { testRefs } from "./tests.ts"
import { watchParent } from "./worker.ts"

function planDiagnostic(entry: string, error: unknown) {
  const source = basename(entry)
  if (!(error instanceof PlanError))
    return {
      code: "LAPEL_ENTRY",
      phase: "load",
      source,
      message: "Could not load the extension definition.",
      next: "Check the module imports and the default export from Extension.make.",
    }
  // Rich planner failures carry declared ids and host names. Never use a thrown cause
  // or an arbitrary interpolated validation message as a machine diagnostic.
  if (error.details) {
    const { code, binding } = error.details
    const messages: Record<string, string> = {
      LAPEL_ENTRY_LOAD: "Could not load the resource entry module.",
      LAPEL_BINDING_HOST: "The selected binding cannot run in this host.",
      LAPEL_BINDING_IDENTITY: "Reuse one valid declaration for this binding ID.",
      LAPEL_BINDING_CYCLE: "The binding dependencies form a cycle.",
      LAPEL_ACTION_CONTRACT: "Default-export the complete implementation for this content script.",
      LAPEL_POPUP_CONTRACT: "Default-export the implementation of the declared popup.",
    }
    const symbol =
      binding === "Popup/close"
        ? "Chrome.closePopup"
        : code === "LAPEL_ACTION_CONTRACT"
          ? "Chrome.ContentScript"
          : code === "LAPEL_POPUP_CONTRACT"
            ? "Chrome.Popup"
            : "Binding.make"
    const fields = Schema.decodeUnknownSync(DiagnosticFields)({
      message: messages[code] ?? "The resource declaration is invalid.",
      phase: code === "LAPEL_ENTRY_LOAD" ? "load" : "plan",
      next:
        code === "LAPEL_ENTRY_LOAD"
          ? "Check the entry path, syntax, imports and module initialization."
          : `bun lapel api ${symbol} --json`,
      ...error.details,
    })
    if (fields.source) {
      const path = fields.source.startsWith("file:") ? fileURLToPath(fields.source) : fields.source
      return { ...fields, source: isAbsolute(path) ? relative(dirname(entry), path) : path }
    }
    return fields
  }
  if (error.message.startsWith("Invalid Chrome version"))
    return {
      code: "LAPEL_VERSION",
      phase: "plan",
      source,
      field: "version",
      message: "Invalid Chrome version.",
      next: "Use one to four integers from 0 to 65535, without leading zeros and not all zero.",
    }
  return {
    code: "LAPEL_PLAN",
    phase: "plan",
    message: "The extension plan is invalid.",
    next: "Run bun lapel inspect locally for the full planning error.",
  }
}

async function report(command: string, entry: string, arg?: string) {
  const source = snapshot(entry)
  const result = await Effect.runPromiseExit(Effect.flatMap(load(entry), plan))
  let sessionDiagnostic: typeof DiagnosticFields.Type | undefined
  const session =
    command === "check"
      ? await sessionStatus(entry).catch((error) => {
          // Only a confirmed inactive endpoint permits a standalone full check.
          // A bad response from a live session cannot establish the loaded revision.
          if (
            arg === "changed" ||
            !(error instanceof Diagnostic) ||
            error.fields.code !== "LAPEL_SESSION_INACTIVE"
          )
            throw error
          sessionDiagnostic = error.fields
          return null
        })
      : null
  if (Exit.isFailure(result))
    return {
      ok: false,
      ...planDiagnostic(entry, Cause.squash(result.cause)),
      revision: source.revision,
      ...(command === "check" && { session, stale: true, sessionDiagnostic }),
    }
  const graph = result.value
  assertInputs(entry, graph, undefined, source.files)
  const tests = await testRefs(entry)
  const data = inspect(graph, entry, tests, command === "inspect" ? arg : undefined)
  if (sourceRevision(entry) !== source.revision)
    return {
      ok: false,
      code: "LAPEL_SOURCE_CHANGED",
      phase: "plan",
      message: "The source changed while planning.",
      next: "Run the command again after saving the files.",
      revision: source.revision,
      stale: true,
    }
  if (command === "inspect" || !("nodes" in data))
    return { ok: true, revision: source.revision, ...data }
  const checked = check({
    entry,
    incremental: arg === "changed",
    source,
    inspection: { ...data, ok: true, revision: source.revision },
    session,
    origin: "fresh",
  })
  return sessionDiagnostic ? { ...checked, sessionDiagnostic } : checked
}

const [command, entry, arg] = process.argv.slice(2)
if (process.send && command && entry) {
  using _parent = watchParent()
  try {
    process.send(await report(command, entry, arg))
  } catch (cause) {
    process.send({
      ok: false,
      ...(cause instanceof Diagnostic
        ? cause.fields
        : {
            code: "LAPEL_INSPECTION",
            phase: "plan",
            message: "Could not inspect the project.",
            next: "Check project permissions and run bun lapel inspect locally.",
          }),
    })
  }
}
