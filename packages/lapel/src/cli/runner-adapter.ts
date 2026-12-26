import { statSync } from "node:fs"
import { isAbsolute } from "node:path"
import type { Inspection, VerificationPlan } from "./change-select.ts"
import { Diagnostic } from "./protocol.ts"
import { digest } from "./revision.ts"
import { decodeRunnerReply, type RunnerJob } from "./runner-protocol.ts"
import type { RunnerInputs } from "./verify-inputs.ts"

export const jobLimit = 64 * 1024
export const replyLimit = 1024 * 1024
const deadline = 180_000

export async function readMessage(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const chunks: Uint8Array[] = []
  let bytes = 0
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        bytes += chunk.length
        if (bytes > limit) throw new Error("Message too large")
        chunks.push(chunk)
      },
    }),
    signal && { signal },
  )
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)))
}

function launch(adapter: string, job: RunnerJob, request: string) {
  try {
    if (!isAbsolute(adapter) || !statSync(adapter).isFile()) throw new Error("Missing adapter")
    // The operator chooses this executable and provisions its working trees.
    // A project's PATH, credentials, environment and files never ride along.
    return Bun.spawn([adapter, job.target], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      stdin: new Blob([request]),
      stdout: "pipe",
      stderr: "ignore",
    })
  } catch {
    throw new Diagnostic({
      code: "VerifyRunnerUnavailable",
      phase: "verify",
      target: job.target,
      message: "The runner adapter is missing or could not start.",
      next: "Pass the absolute path to an executable adapter with --runner.",
    })
  }
}

async function exchange(
  adapter: string,
  job: RunnerJob,
  catalog: Inspection,
  plan: VerificationPlan,
  signal?: AbortSignal,
) {
  const request = `${JSON.stringify(job)}\n`
  const invalid = new Diagnostic({
    code: "VerifyRunnerProtocol",
    phase: "verify",
    target: job.target,
    message: "The adapter did not complete one bounded verification exchange.",
    next: "Check the adapter exit status, timeout and protocol. Inspect the runner before retrying.",
  })
  if (Buffer.byteLength(request) > jobLimit) throw invalid
  signal?.throwIfAborted()
  const child = launch(adapter, job, request)
  const controller = new AbortController()
  const interrupted = Promise.withResolvers<never>()
  const cancel = () => interrupted.reject(invalid)
  const timer = setTimeout(cancel, deadline)
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    // Bound both process lifetime and pipe lifetime. A surviving descendant
    // holding the write end must not extend the protocol deadline.
    const [value, code] = await Promise.race([
      Promise.all([readMessage(child.stdout, replyLimit, controller.signal), child.exited]),
      interrupted.promise,
    ])
    if (code !== 0 || child.signalCode) throw invalid
    return decodeRunnerReply(value, job, plan.affected.tests, catalog.nodes)
  } catch {
    controller.abort()
    // Let the adapter stop its isolated job before resorting to a hard stop.
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }, 2000)
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
      await child.exited
    } finally {
      clearTimeout(force)
    }
    throw invalid
  } finally {
    signal?.removeEventListener("abort", cancel)
    clearTimeout(timer)
  }
}

export async function runAdapter(
  adapter: string,
  inputs: RunnerInputs,
  catalog: Inspection,
  plan: VerificationPlan,
  artifactSha256: string,
  signal?: AbortSignal,
) {
  const selected = new Set(plan.affected.tests)
  const selection = catalog.tests.flatMap((ref, index) => (selected.has(ref) ? [index] : []))
  if (selection.length !== plan.affected.tests.length) throw new Error("Unknown selection")
  const job: RunnerJob = {
    protocol: 1,
    id: crypto.randomUUID(),
    target: catalog.target,
    revision: catalog.revision,
    declarations: inputs.declarations,
    toolchain: inputs.toolchain,
    inspectionSha256: digest(JSON.stringify(catalog)),
    artifactSha256,
    planSha256: digest(JSON.stringify(plan)),
    selection,
  }
  const reply = await exchange(adapter, job, catalog, plan, signal)
  if (reply.status === "executed") return reply
  if (reply.status === "stale")
    throw new Diagnostic({
      code: "VerifyRunnerMismatch",
      phase: "verify",
      target: job.target,
      field: reply.field,
      message: `The ${job.target} runner's ${reply.field} did not match the coordinator.`,
      next: "Refresh the runner's project, dependencies and toolchain, then repeat the same command with --runner.",
    })
  const blocked = reply.status === "blocked"
  throw new Diagnostic({
    code: blocked ? "VerifyRunnerBlocked" : "VerifyRunnerFailed",
    phase: "verify",
    target: job.target,
    message: blocked
      ? "The requested operating system or isolated browser was unavailable."
      : "The runner could not verify the requested build.",
    next: "Check the prepared checkout, toolchain, target and isolated browser on the runner.",
  })
}
