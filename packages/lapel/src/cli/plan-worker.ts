import { basename, dirname, isAbsolute, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { Cause, Effect, Exit, Schema } from "effect"
import { declaredTargets, PlanError, plan } from "../plan.ts"
import { type TargetName, targetLabels } from "../target.ts"
import { check } from "./check.ts"
import { sessionStatus } from "./dev/client.ts"
import { inspect } from "./discovery.ts"
import { load } from "./load.ts"
import { Diagnostic, DiagnosticFields, TargetName as TargetSchema } from "./protocol.ts"
import { assertInputs, digest, snapshot, sourceRevision } from "./revision.ts"
import { testRefs } from "./tests.ts"
import { watchParent } from "./worker.ts"

function planDiagnostic(entry: string, error: unknown, target: TargetName) {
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
    const { code, binding, capability } = error.details
    const messages: Record<string, string> = {
      LAPEL_TARGET: "Declare a nonempty list of distinct browser targets.",
      LAPEL_TARGET_UNDECLARED: "The extension does not declare the requested target.",
      LAPEL_TARGET_UNSUPPORTED: "The target does not support this capability or shortcut.",
      LAPEL_UNKNOWN_CAPABILITY: "The browser capability is unknown.",
      LAPEL_FIREFOX_ID: "The Firefox add-on identifier is invalid.",
      LAPEL_FIREFOX_DATA_COLLECTION: "The Firefox data collection declaration is invalid.",
      LAPEL_MANIFEST: "The manifest metadata or command is invalid.",
      LAPEL_ENTRY_LOAD: "Could not load the resource entry module.",
      LAPEL_BINDING_HOST: "The selected binding cannot run in this host.",
      LAPEL_BINDING_IDENTITY: "Reuse one valid declaration for this binding ID.",
      LAPEL_BINDING_CYCLE: "The binding dependencies form a cycle.",
      LAPEL_ACTION_CONTRACT: "Default-export the complete implementation for this content script.",
      LAPEL_ACTION_CALLER:
        "A worker action requires an allowed caller. Use a popup, new tab or isolated automatic content script in its from list.",
      LAPEL_WORKER_PERMISSION:
        "Declare the permission required by this event on its worker and supply a reason.",
      LAPEL_WORKER_CONTRACT:
        "Declare one Chrome worker with valid permissions and default-export its implementation.",
      LAPEL_PERMISSIONS_CONTRACT: "Declare Chrome permissions, each with a nonempty reason.",
      LAPEL_CONTENT_CONTRACT:
        "Declare an automatic Chrome content script with valid matches and timing and default-export its implementation.",
      LAPEL_ACTIVATION:
        "Name an activation entry that default-exports Activation.make and choose how the script loads. A worker load needs a Chrome.Worker with scripting and a host for every match.",
      LAPEL_POPUP_CONTRACT: "Default-export the implementation of the declared popup.",
      LAPEL_NEW_TAB_CONTRACT:
        "Declare one new tab with valid styles and default-export its implementation.",
      LAPEL_COMPUTE_CONTRACT:
        "Declare a compute worker with at least one action and default-export its complete implementation.",
      LAPEL_STORAGE_KEYS: "Two declarations claim the same key of one storage area.",
      LAPEL_PREPARE:
        "Prepare only storage reads, preferences and document sessions that the page's commands or subscriptions use.",
    }
    const symbols: Record<string, string> = {
      LAPEL_TARGET: "Extension.make",
      LAPEL_TARGET_UNDECLARED: `${targetLabels[target]}.Target`,
      LAPEL_TARGET_UNSUPPORTED:
        capability === "Chrome.Worker"
          ? "Chrome.Worker"
          : capability === "automatic"
            ? "Chrome.ContentScript"
            : "Browser.whenSupported",
      LAPEL_UNKNOWN_CAPABILITY: "Browser.Capability",
      LAPEL_FIREFOX_ID: "Firefox.Target",
      LAPEL_FIREFOX_DATA_COLLECTION: "Firefox.Target",
      LAPEL_MANIFEST: "Extension.make",
      LAPEL_ACTION_CONTRACT: "Browser.ContentScript",
      LAPEL_ACTION_CALLER: "Chrome.Worker",
      LAPEL_WORKER_PERMISSION: "Chrome.Worker",
      LAPEL_WORKER_CONTRACT: "Chrome.Worker",
      LAPEL_PERMISSIONS_CONTRACT: "Chrome.Permissions",
      LAPEL_CONTENT_CONTRACT: "Chrome.ContentScript",
      LAPEL_ACTIVATION: "Activation.make",
      LAPEL_POPUP_CONTRACT: "Browser.Popup",
      LAPEL_NEW_TAB_CONTRACT: "Chrome.NewTab",
      LAPEL_COMPUTE_CONTRACT: "Browser.ComputeWorker",
      LAPEL_STORAGE_KEYS: "Browser.Storage",
      LAPEL_PREPARE: "Panel.commands",
    }
    const symbol =
      symbols[code] ?? (binding === "Popup/close" ? "Browser.closePopup" : "Binding.make")
    const declared = error.details.expected?.find(Schema.is(TargetSchema))
    const fields = Schema.decodeUnknownSync(DiagnosticFields)({
      message: messages[code] ?? "The resource declaration is invalid.",
      phase: code === "LAPEL_ENTRY_LOAD" ? "load" : "plan",
      next:
        code === "LAPEL_ENTRY_LOAD"
          ? "Check the entry path, syntax, imports and module initialization."
          : code === "LAPEL_TARGET_UNSUPPORTED" &&
              target === "safari" &&
              capability === "openShortcuts"
            ? "Use Browser.whenSupported(Browser.Capability.openShortcuts, Browser.openShortcuts) and show Safari Settings instructions when unavailable."
            : code === "LAPEL_TARGET_UNDECLARED" && declared
              ? `Run bun lapel inspect --target ${declared} --json or declare the requested target with ${symbol}.`
              : `bun lapel api ${symbol} --json`,
      ...error.details,
    })
    if (fields.source) {
      const path = fields.source.startsWith("file:") ? fileURLToPath(fields.source) : fields.source
      return { ...fields, source: isAbsolute(path) ? relative(dirname(entry), path) : path }
    }
    return fields
  }
  if (error.message.startsWith(`Invalid ${targetLabels[target]} version`))
    return {
      code: "LAPEL_VERSION",
      phase: "plan",
      source,
      field: "version",
      message: `Invalid ${targetLabels[target]} version.`,
      next: "Use one to four integers from 0 to 65535, without leading zeros and not all zero.",
    }
  return {
    code: "LAPEL_PLAN",
    phase: "plan",
    message: "The extension plan is invalid.",
    next: `Run bun lapel inspect --target ${target} locally for the full planning error.`,
  }
}

async function report(command: string, entry: string, target: TargetName, arg?: string) {
  const source = snapshot(entry)
  if (command === "targets") {
    const listed = await Effect.runPromiseExit(Effect.flatMap(load(entry), declaredTargets))
    if (Exit.isFailure(listed))
      return {
        ok: false,
        ...planDiagnostic(entry, Cause.squash(listed.cause), target),
        revision: source.revision,
      }
    const { targets: declarations, seen } = listed.value
    if (sourceRevision(entry) !== source.revision)
      throw new Diagnostic({
        code: "LAPEL_SOURCE_CHANGED",
        phase: "plan",
        message: "The source changed while listing targets.",
        next: "Run the command on a stable revision.",
      })
    return {
      ok: true,
      revision: source.revision,
      targets: [...seen],
      declarations: digest(JSON.stringify(declarations)),
    }
  }
  const result = await Effect.runPromiseExit(
    Effect.flatMap(load(entry), (extension) => plan(extension, target)),
  )
  let sessionDiagnostic: typeof DiagnosticFields.Type | undefined
  const session =
    command === "check"
      ? await sessionStatus(entry, target).catch((error) => {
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
      ...planDiagnostic(entry, Cause.squash(result.cause), target),
      revision: source.revision,
      ...(command === "check" && { session, stale: true, sessionDiagnostic }),
    }
  const graph = result.value
  assertInputs(entry, graph, undefined, source.files)
  const tests = await testRefs(entry)
  const data =
    command === "explain"
      ? (await import("./explain.ts")).explain(graph, entry, tests, arg ?? "")
      : inspect(graph, entry, tests, command === "inspect" ? arg : undefined)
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

const [command, entry, name = "chrome", arg] = process.argv.slice(2)
if (process.send && command && entry) {
  using _parent = watchParent()
  const target = Schema.decodeUnknownSync(TargetSchema)(name)
  try {
    process.send({ target, ...(await report(command, entry, target, arg)) })
  } catch (cause) {
    process.send({
      ok: false,
      target,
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
