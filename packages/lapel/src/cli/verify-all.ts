import { isDeepStrictEqual } from "node:util"
import { resolveBase } from "./baseline.ts"
import { Diagnostic } from "./protocol.ts"
import { verify } from "./verify.ts"
import { matrix, toolchain } from "./verify-inputs.ts"
import {
  diagnosticReport,
  evidenceSummary,
  explainGaps,
  rerun,
  selectionInfo,
  unverified,
} from "./verify-report.ts"

// Keep the browser processes sequential. Each target retains its own archive,
// diagnostics and scenario evidence. A changed input invalidates the whole set.
export async function verifyAll(
  entry: string,
  options: Omit<Parameters<typeof verify>[1], "target" | "inputs">,
) {
  let first: Awaited<ReturnType<typeof matrix>>
  let tools: ReturnType<typeof toolchain> | undefined
  try {
    first = await matrix(entry)
    if (options.runner && !options.plan) tools = toolchain(entry)
  } catch (error) {
    if (!(error instanceof Diagnostic)) throw error
    const command = rerun(entry, "all", options)
    const diagnostics = diagnosticReport("all", [error.fields], command)
    return {
      ...diagnostics[0],
      ok: false,
      status: "failed",
      selection: selectionInfo(options),
      rerun: command,
      diagnostics,
      results: [],
    }
  }
  const { targets, revision } = first
  const results: Awaited<ReturnType<typeof verify>>[] = []
  const diagnostics: Diagnostic["fields"][] = []
  let stale = false
  let commit: string | undefined
  const ref = options.base ?? (options.smart ? "HEAD" : undefined)
  if (ref !== undefined) {
    try {
      commit = resolveBase(entry, ref)
    } catch (error) {
      if (!(error instanceof Diagnostic)) throw error
      if (!options.smart || error.fields.code !== "VerifyBase") diagnostics.push(error.fields)
    }
  }
  if (!diagnostics.length)
    for (const target of targets) {
      options.signal?.throwIfAborted()
      // ZIPs, screenshots and baselines belong to installed scenarios, which are Chrome only.
      const chromeOnly = typeof options.runner === "object" && target !== "chrome"
      const result = await verify(entry, {
        ...options,
        ...(chromeOnly && { runner: {} }),
        target,
        ...(tools && { inputs: { ...first, toolchain: tools } }),
      })
      results.push(result)
      options.signal?.throwIfAborted()
      stale =
        result.stale ||
        result.target !== target ||
        result.revision !== revision ||
        (!!result.plan?.base && result.plan.base.commit !== commit)
      try {
        stale ||=
          !isDeepStrictEqual(first, await matrix(entry)) ||
          (!!tools && !isDeepStrictEqual(tools, toolchain(entry))) ||
          (ref !== undefined && commit !== undefined && commit !== resolveBase(entry, ref))
      } catch {
        stale = true
      }
      if (stale) break
    }
  if (stale)
    diagnostics.push({
      code: "VerifyStale",
      phase: "verify",
      message:
        "Sources, declared targets, runner inputs or the Git base changed during verification.",
      next:
        typeof options.runner === "string"
          ? "Repeat the same command with --runner on a stable revision."
          : options.runner || options.local
            ? "Repeat the same command on a stable revision."
            : "Run lapel verify --all on a stable revision.",
    })
  const status = stale
    ? "stale"
    : diagnostics.length
      ? "blocked"
      : ((["failed", "incomplete", "blocked", "partial"] as const).find((status) =>
          results.some((result) => result.status === status),
        ) ?? (options.plan ? "planned" : "passed"))
  const command = rerun(entry, "all", options, commit)
  return {
    selection: selectionInfo(options, commit),
    rerun: command,
    ok:
      !stale &&
      !diagnostics.length &&
      results.length === targets.length &&
      results.every((result) => result.ok),
    status,
    ...(options.strict && { strict: options.strict }),
    revision,
    targets,
    stale,
    results: stale
      ? results.map((result) => ({
          ...result,
          ok: false,
          stale: true,
          status: "stale" as const,
          checks: {
            ...result.checks,
            scenarios: result.checks.scenarios === "not-run" ? "not-run" : "stale",
          },
          evidenceSummary: evidenceSummary(result.plan, [], false),
          unverified: explainGaps(unverified(result.plan, result.required, [], [], true), {
            entry,
            target: result.target,
            options,
            plan: result.plan,
          }),
          receipts: result.receipts.map((receipt) => ({
            ...receipt,
            stale: true,
            status: "stale" as const,
          })),
          evidence: result.evidence.map((item) => ({ ...item, status: "stale" as const })),
        }))
      : results,
    diagnostics: diagnosticReport("all", diagnostics, command),
    planOnly: options.plan,
    clean: options.base === undefined && !options.smart,
  }
}
