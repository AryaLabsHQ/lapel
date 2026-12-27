import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { Schema } from "effect"
import { workdir } from "./cache.ts"
import type { Inspection, VerificationPlan } from "./change-select.ts"
import { Baseline, impact, projectBaseline } from "./check.ts"
import type { OfflineOptions } from "./offline.ts"
import { Diagnostic, matchesId } from "./protocol.ts"
import { digest, snapshot } from "./revision.ts"
import { type RunnerInputs, toolchain } from "./verify-inputs.ts"

export type Focus =
  | { readonly kind: "resource"; readonly id: string }
  | { readonly kind: "visual"; readonly changed: boolean }

const parseBaseline = Schema.decodeUnknownSync(Baseline, { onExcessProperty: "error" })

// A check and a visual run have separate baselines. A planning-only invocation
// must never make a changed interaction disappear from the next test run.
function visualBaseline(entry: string, inputs: Pick<RunnerInputs, "toolchain">) {
  const key = digest(JSON.stringify([basename(entry), inputs.toolchain]))
  return join(workdir(entry), `visual-${key}.json`)
}

function prior(entry: string, inputs: Pick<RunnerInputs, "toolchain">) {
  try {
    const file = visualBaseline(entry, inputs)
    if (!lstatSync(file).isFile()) return null
    const baseline = parseBaseline(JSON.parse(readFileSync(file, "utf8")))
    return baseline.target === "chrome" ? baseline : null
  } catch {
    return null
  }
}

// This fast path makes no browser assertion and cannot publish a baseline.
// Re-read both the source and the toolchain before reporting that nothing changed.
export function unchangedVisual(entry: string) {
  const current = { toolchain: toolchain(entry) }
  const last = prior(entry, current)
  if (!last || snapshot(entry).revision !== last.revision) return
  if (visualBaseline(entry, current) !== visualBaseline(entry, { toolchain: toolchain(entry) }))
    return
  if (snapshot(entry).revision !== last.revision) return
  return {
    ok: true,
    status: "unaffected",
    target: "chrome",
    revision: last.revision,
    clean: false,
    focus: { kind: "visual", changed: true },
    baseline: last.revision,
    stale: false,
    checks: { typecheck: "not-run", build: "not-run", chrome: "not-run", scenarios: "not-run" },
    plan: null,
    artifact: null,
    browser: null,
    receipts: [],
    evidence: [],
    diagnostics: [],
  }
}

export function focusPlan(
  entry: string,
  inputs: RunnerInputs,
  catalog: Inspection,
  plan: VerificationPlan,
  focus: Focus,
  options: OfflineOptions,
) {
  const visual = focus.kind === "visual"
  const current = projectBaseline(snapshot(entry), catalog)
  if (current.revision !== inputs.revision)
    throw new Diagnostic({
      code: "VerifyStale",
      phase: "plan",
      message: "Sources changed during test selection.",
      next: "Retry on a stable revision.",
    })
  // PNG baselines are external inputs, so always check them when supplied.
  const before = visual && focus.changed && !options.baselines ? prior(entry, inputs) : null
  const delta = impact(before, current, basename(entry))
  const groups = new Set(
    catalog.tests
      .filter(
        (test) =>
          test.layer === "browser" && (visual ? test.installation : matchesId(test, focus.id)),
      )
      .map((test) => test.id),
  )
  if (!groups.size)
    throw new Diagnostic({
      code: "NoMatchingTests",
      phase: "test",
      message: "No registered browser scenarios match this selection.",
      next: "Use lapel inspect --json to list registered browser scenarios and their owners.",
    })
  // The worker runs entire (owner, layer) groups. Preserve catalog order and
  // identity for runner selection, including other cases on the same owner.
  const affected = new Set(
    delta.affected.tests.filter((test) => test.layer === "browser").map((test) => test.id),
  )
  const tests = catalog.tests.filter(
    (test) => test.layer === "browser" && groups.has(test.id) && (!before || affected.has(test.id)),
  )
  const ids = new Set(tests.flatMap((test) => [test.id, ...(test.covers ?? [])]))
  const focused: VerificationPlan = {
    ...plan,
    changed: delta.changed,
    affected: {
      ...plan.affected,
      ids: [...ids].sort(),
      actions: plan.affected.actions.filter((id) => ids.has(id)),
      tests,
    },
    coverage: { unverifiedTriggers: [], missingBrowser: [], directPopupCommands: [] },
  }
  return {
    plan: focused,
    baseline: before?.revision ?? null,
    accept() {
      if (!visual) return
      const file = visualBaseline(entry, inputs)
      const stage = `${file}.${crypto.randomUUID()}`
      writeFileSync(stage, JSON.stringify(current), { flag: "wx", mode: 0o600 })
      renameSync(stage, file)
    },
  }
}
