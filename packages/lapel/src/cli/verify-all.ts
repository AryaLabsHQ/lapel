import { isDeepStrictEqual } from "node:util"
import { resolveBase } from "./baseline.ts"
import { Diagnostic } from "./protocol.ts"
import { verify } from "./verify.ts"
import { matrix, toolchain } from "./verify-inputs.ts"

// Keep the browser processes sequential. Each target retains its own archive,
// diagnostics and scenario evidence. A changed input invalidates the whole set.
export async function verifyAll(
  entry: string,
  options: Omit<Parameters<typeof verify>[1], "target" | "inputs">,
) {
  const first = await matrix(entry)
  const tools = options.runner && !options.plan ? toolchain(entry) : undefined
  const { targets, revision } = first
  const results: Awaited<ReturnType<typeof verify>>[] = []
  const diagnostics: Diagnostic["fields"][] = []
  let stale = false
  let commit: string | undefined
  if (options.base !== undefined) {
    try {
      commit = resolveBase(entry, options.base)
    } catch (error) {
      if (!(error instanceof Diagnostic)) throw error
      diagnostics.push(error.fields)
    }
  }
  if (!diagnostics.length)
    for (const target of targets) {
      options.signal?.throwIfAborted()
      const result = await verify(entry, {
        ...options,
        target,
        ...(tools && { inputs: { ...first, toolchain: tools } }),
      })
      results.push(result)
      options.signal?.throwIfAborted()
      stale =
        result.stale ||
        result.target !== target ||
        result.revision !== revision ||
        (!!result.plan && result.plan.base?.commit !== commit)
      try {
        stale ||=
          !isDeepStrictEqual(first, await matrix(entry)) ||
          (!!tools && !isDeepStrictEqual(tools, toolchain(entry))) ||
          (options.base !== undefined && commit !== resolveBase(entry, options.base))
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
      next: options.runner
        ? "Repeat the same command with --runner on a stable revision."
        : "Run lapel verify --all on a stable revision.",
    })
  const status = stale
    ? "stale"
    : diagnostics.length
      ? "blocked"
      : ((["failed", "incomplete", "blocked"] as const).find((status) =>
          results.some((result) => result.status === status),
        ) ?? (options.plan ? "planned" : "passed"))
  return {
    ok:
      !stale &&
      !diagnostics.length &&
      results.length === targets.length &&
      results.every((result) => result.ok),
    status,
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
          receipts: result.receipts.map((receipt) => ({
            ...receipt,
            stale: true,
            status: "stale" as const,
          })),
          evidence: result.evidence.map((item) => ({ ...item, status: "stale" as const })),
        }))
      : results,
    diagnostics,
    planOnly: options.plan,
    clean: options.base === undefined,
  }
}
