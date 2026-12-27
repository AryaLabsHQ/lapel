import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { needsNative, openBrowser } from "./browser-driver.ts"
import { loadInspection } from "./change-select.ts"
import { Diagnostic, type TestRef } from "./protocol.ts"
import { digest, sourceRevision } from "./revision.ts"
import { jobLimit, readMessage, replyLimit, runnerDeadlineMs } from "./runner-adapter.ts"
import {
  decodeRunnerJob,
  decodeRunnerReply,
  groupTests,
  type RunnerJob,
  type RunnerReply,
  runnerPlatform,
} from "./runner-protocol.ts"
import type { TestReceipt } from "./tests.ts"
import { buildZip, extract, runGroup } from "./verify.ts"
import { type RunnerInputs, runnerInputs } from "./verify-inputs.ts"

function mismatch(job: RunnerJob, inputs: RunnerInputs) {
  if (!inputs.targets.includes(job.target)) return "target"
  if (inputs.revision !== job.revision) return "revision"
  if (inputs.declarations !== job.declarations) return "declarations"
  if (inputs.toolchain.bun !== job.toolchain.bun) return "bun"
  if (inputs.toolchain.lapelSha256 !== job.toolchain.lapelSha256) return "lapel"
  if (inputs.toolchain.lockfileSha256 !== job.toolchain.lockfileSha256) return "lockfile"
}

// The coordinator owns the Git base and selection. Only catalog indexes cross
// the boundary. The test worker always runs an entire (id, layer) group.
function select(tests: readonly TestRef[], selection: readonly number[]) {
  const selected: TestRef[] = []
  for (const index of selection) {
    const ref = tests[index]
    if (!ref) return
    selected.push(ref)
  }
  const all = groupTests(tests)
  for (const [key, group] of groupTests(selected)) if (all.get(key)?.length !== group.length) return
  return selected
}

// An adapter returns every receipt in one message. Reserve a chance for each
// later case without limiting a slow upgrade to an equal share of a fast suite.
// Local verification has no adapter deadline and keeps normal per-case limits.
export function scenarioBudget(tests: readonly TestRef[], end: number) {
  let remaining = tests.filter((test) => test.layer === "browser").length
  return () => {
    const now = performance.now()
    const reserve = Math.min(5000, Math.max(0, end - now) / Math.max(1, remaining))
    remaining = Math.max(0, remaining - 1)
    return end - reserve * remaining
  }
}

async function execute(entry: string, job: RunnerJob): Promise<RunnerReply> {
  const finishCasesBy = performance.now() + runnerDeadlineMs - 30_000
  const { target, revision } = job
  const platform = process.platform
  if (platform !== runnerPlatform(target)) return { job, status: "blocked" }
  const stale = (field: Extract<RunnerReply, { status: "stale" }>["field"]): RunnerReply => ({
    job,
    status: "stale",
    field,
  })
  const initial = mismatch(job, await runnerInputs(entry))
  if (initial) return stale(initial)

  const catalog = await loadInspection(entry, target)
  if (digest(JSON.stringify(catalog)) !== job.inspectionSha256) return stale("inspection")
  const selected = select(catalog.tests, job.selection)
  if (!selected) return { job, status: "failed" }

  using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-job-"))
  const outdir = join(scratch.path, "bundle")
  const unpacked = join(scratch.path, "unpacked")
  let archiveSha256: string
  try {
    await buildZip(entry, target, outdir)
    archiveSha256 = (await extract(scratch.path, outdir, unpacked)).sha256
  } catch {
    return { job, status: "failed", code: "VerifyRunnerBuild" }
  }
  const beforeInstall = mismatch(job, await runnerInputs(entry))
  if (beforeInstall) return stale(beforeInstall)
  if (archiveSha256 !== job.artifactSha256) return stale("archive")

  await using session = await openBrowser(
    target,
    unpacked,
    selected.some(needsNative),
    catalog.menus,
    selected,
  )
  if (session.target !== target || !session.version) return { job, status: "failed" }
  const browser = { target, version: session.version, native: session.native }
  const receipts: TestReceipt[] = []
  const nextDeadline = selected.some((test) => test.installation)
    ? scenarioBudget(selected, finishCasesBy)
    : undefined
  for (const group of groupTests(selected).values()) {
    const first = group[0]
    if (!first || sourceRevision(entry) !== revision) return stale("revision")
    const receipt = await runGroup(entry, session, catalog, first, nextDeadline)
    if (receipt.stale || receipt.revision !== revision) return stale("revision")
    receipts.push(receipt)
  }
  const final = mismatch(job, await runnerInputs(entry))
  if (final) return stale(final)
  if (!isDeepStrictEqual(catalog, await loadInspection(entry, target))) return stale("inspection")
  try {
    return decodeRunnerReply(
      { job, status: "executed", platform, browser, receipts },
      job,
      selected,
      catalog.nodes,
    )
  } catch {
    return { job, status: "failed", code: "VerifyRunnerReceipt" }
  }
}

export async function serve(entry: string) {
  if (process.stdin.isTTY) return
  let job: RunnerJob
  try {
    job = decodeRunnerJob(await readMessage(Bun.stdin.stream(), jobLimit))
  } catch {
    return
  }
  const response = await execute(entry, job).catch((error): RunnerReply => {
    const code = error instanceof Diagnostic ? error.fields.code : undefined
    if (code === "LAPEL_SOURCE_CHANGED" || code === "VerifyStale")
      return { job, status: "stale", field: "revision" }
    if (code === "LAPEL_INSTALLATION_OFFLINE") return { job, status: "blocked", code }
    if (code === "LAPEL_DRIVER_UNAVAILABLE" || code === "LAPEL_FIREFOX_DISPLAY")
      return { job, status: "blocked" }
    if (
      code === "VerifyRunnerInputs" ||
      (job.target === "safari" &&
        (code === "LAPEL_SAFARI_INSTALL" || code === "LAPEL_SAFARI_TEARDOWN"))
    )
      return { job, status: "failed", code }
    return { job, status: "failed" }
  })
  const encoded = JSON.stringify(response)
  if (Buffer.byteLength(encoded) < replyLimit) return encoded
}
