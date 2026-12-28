import { fileURLToPath } from "node:url"
import { Exit, Schema } from "effect"
import { MissingCoverage } from "../testing/controls.ts"
import { Assertion, type CaseResult, type FailureDetail } from "./failure.ts"

// Effect UI errors can include a complete rendered tree. Classify known
// prefixes only. Never forward a message, locator, stack frame or cause.
const isAssertion = Schema.is(Assertion)
function classify(error: Error, fallback: FailureDetail["category"]): FailureDetail {
  const message = error.message
  if (/^(?:Locator|(?:Html)?(?:Scene|Play)\.\w+): nothing matches /.test(message))
    return { category: "missing" }
  if (/^(?:Locator|(?:Html)?(?:Scene|Play)\.\w+): \d+ elements match /.test(message))
    return { category: "ambiguous" }
  if (/^(?:Html)?(?:Scene|Play|Story)\.expect/.test(message)) {
    const method = /\)\.(to\w+)\(/.exec(message)?.[1]
    return { category: "assertion", ...(isAssertion(method) && { assertion: method }) }
  }
  return { category: error.name === "AssertionError" ? "assertion" : fallback }
}

const browserFrames = new Set(
  [
    import.meta.resolve("../testing/browser.ts"),
    import.meta.resolve("../testing/controls.ts"),
    import.meta.resolve("../testing/fixture-session.ts"),
  ].flatMap((url) => [url, fileURLToPath(url)]),
)

// Accept a line only for the source already registered for this exact case.
// Bun and Effect's captured call sites can use paths or file URLs.
function sourceLine(error: Error, source: string, direct: boolean) {
  const path = fileURLToPath(source)
  let stack: string | undefined
  try {
    stack = error.stack
  } catch {
    // A custom stack formatter or getter must not terminate the worker.
    return
  }
  if (typeof stack !== "string") return
  for (const frame of stack.split("\n", 256)) {
    if (frame.length > 4096) continue
    const match = /^\s+at (?:.* \()?(.+):(\d{1,8}):\d+\)?$/.exec(frame)
    if (!match?.[1]) continue
    if (match[1] !== path && match[1] !== source) {
      // A helper can issue several operations. Do not attribute one of them
      // to a more distant frame that only invoked the helper.
      if (direct && !browserFrames.has(match[1])) return
      continue
    }
    const line = Number(match[2])
    if (line > 0 && line <= 10_000_000) return line
  }
}

export function effectResult(
  exit: Exit.Exit<void, unknown>,
  source: string,
  failedSite?: Error,
): CaseResult {
  // The browser host keeps the first failed operation even if the scenario
  // catches the failure. Its result and call site must refer to that same step.
  if (failedSite) {
    const line = sourceLine(failedSite, source, true)
    return { category: "effect", ...(line && { line }) }
  }
  if (Exit.isSuccess(exit)) return true
  const reason = exit.cause.reasons[0]
  if (!reason || reason._tag === "Interrupt") return { category: "interrupted" }
  const fallback = reason._tag === "Die" ? "defect" : "effect"
  const error = reason._tag === "Die" ? reason.defect : reason.error
  try {
    if (error instanceof Error) {
      if (error.cause instanceof MissingCoverage) {
        const line = sourceLine(error.cause.site, source, true)
        return { category: "missing-coverage", ...(line && { line }) }
      }
      const line = sourceLine(error, source, false)
      return { ...classify(error, fallback), ...(line && { line }) }
    }
  } catch {
    // User exceptions may implement throwing property accessors.
  }
  return { category: fallback }
}
