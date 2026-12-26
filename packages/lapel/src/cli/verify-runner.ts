import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { needsNative, openBrowser } from "./browser-driver.ts"
import { loadInspection } from "./change-select.ts"
import { Diagnostic, type TestRef } from "./protocol.ts"
import { digest, sourceRevision } from "./revision.ts"
import { jobLimit, readMessage, replyLimit } from "./runner-adapter.ts"
import {
  decodeRunnerJob,
  decodeRunnerReply,
  groupTests,
  type RunnerJob,
  type RunnerReply,
} from "./runner-protocol.ts"
import type { TestReceipt } from "./tests.ts"
import { buildZip, extract, runGroup } from "./verify.ts"
import { runnerInputs } from "./verify-inputs.ts"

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

async function execute(entry: string, job: RunnerJob): Promise<RunnerReply> {
  const { target, revision } = job
  const platform = process.platform
  if (platform !== "linux") return { job, status: "blocked" }
  const stale = { job, status: "stale" } as const
  const inputs = await runnerInputs(entry)
  if (
    inputs.revision !== revision ||
    !inputs.targets.includes(target) ||
    inputs.declarations !== job.declarations ||
    !isDeepStrictEqual(inputs.toolchain, job.toolchain)
  )
    return stale

  const catalog = await loadInspection(entry, target)
  if (digest(JSON.stringify(catalog)) !== job.inspectionSha256) return stale
  const selected = select(catalog.tests, job.selection)
  if (!selected) return { job, status: "failed" }

  using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-job-"))
  const outdir = join(scratch.path, "bundle")
  const unpacked = join(scratch.path, "unpacked")
  await buildZip(entry, target, outdir)
  const artifact = await extract(scratch.path, outdir, unpacked)
  if (
    artifact.sha256 !== job.artifactSha256 ||
    !isDeepStrictEqual(inputs, await runnerInputs(entry))
  )
    return stale

  await using session = await openBrowser(
    target,
    unpacked,
    selected.some(needsNative),
    catalog.menus,
  )
  if (session.target !== target || !session.version) return { job, status: "failed" }
  const browser = { target, version: session.version, native: session.native }
  const receipts: TestReceipt[] = []
  for (const group of groupTests(selected).values()) {
    const first = group[0]
    if (!first || sourceRevision(entry) !== revision) return stale
    const receipt = await runGroup(entry, session, catalog, first)
    if (receipt.stale || receipt.revision !== revision) return stale
    receipts.push(receipt)
  }
  if (
    !isDeepStrictEqual(catalog, await loadInspection(entry, target)) ||
    !isDeepStrictEqual(inputs, await runnerInputs(entry))
  )
    return stale
  return decodeRunnerReply(
    { job, status: "executed", platform, browser, receipts },
    job,
    selected,
    catalog.nodes,
  )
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
    const status =
      code === "LAPEL_SOURCE_CHANGED" || code === "VerifyStale"
        ? "stale"
        : code === "LAPEL_DRIVER_UNAVAILABLE" || code === "LAPEL_FIREFOX_DISPLAY"
          ? "blocked"
          : "failed"
    return { job, status }
  })
  const encoded = JSON.stringify(response)
  if (Buffer.byteLength(encoded) < replyLimit) return encoded
}
