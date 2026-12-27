import assert from "node:assert/strict"
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import framework from "../../package.json" with { type: "json" }
import type { Inspection, VerificationPlan } from "./change-select.ts"
import { stagePrevious, stageProject } from "./offline/inputs.ts"
import { Diagnostic } from "./protocol.ts"
import { runAdapter } from "./runner-adapter.ts"
import type { TestReceipt } from "./tests.ts"
import type { RunnerInputs } from "./verify-inputs.ts"
import { collectVisuals, exportVisuals, stageBaselines } from "./visual.ts"

export interface OfflineOptions {
  readonly previousZip?: string
  readonly artifacts?: string
  readonly baselines?: string
  readonly captureFailures?: boolean
}

async function command(args: string[], signal?: AbortSignal, timeout = 30_000) {
  signal?.throwIfAborted()
  const { PATH, HOME, DOCKER_CONFIG, DOCKER_CONTEXT, DOCKER_HOST } = process.env
  const inspect = args[1] === "context"
  const proc = Bun.spawn(args, {
    cwd: "/",
    env: { PATH, HOME, DOCKER_CONFIG, ...(inspect && { DOCKER_CONTEXT, DOCKER_HOST }) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout,
    killSignal: "SIGKILL",
    ...(signal && { signal }),
  })
  const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  assert(code === 0 && !proc.signalCode)
  return output.trim()
}

async function localDocker(signal?: AbortSignal) {
  const bin = Bun.which("docker")
  assert(bin)
  const socket = await command(
    [bin, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    signal,
  )
  assert(/^unix:\/\/\/[^\r\n]+$/.test(socket))
  return [bin, "--host", socket]
}

const errors = {
  docker: [
    "A local Docker engine is unavailable.",
    "Start Docker with a local Unix socket and verify docker context inspect.",
  ],
  project: [
    "Could not stage the offline project.",
    "Use a frozen bun.lock, public registry packages, regular workspace files and declared .patch files inside the project.",
  ],
  image: [
    "Docker could not prepare the browser and frozen dependencies.",
    "Check network access for the initial image build, the Bun version, Playwright and bun install --frozen-lockfile --ignore-scripts.",
  ],
  job: [
    "Could not prepare the disposable browser container.",
    "Check Docker disk space and access to the local Linux engine.",
  ],
  visuals: [
    "Could not verify the offline screenshots.",
    "Use a fresh folder under test-results or outside the project, separate from the baselines. Check PNG names, sizes and receipts.",
  ],
  cleanup: [
    "Docker did not confirm container removal.",
    "Check the local Docker engine and inspect containers labeled lapel.offline before running again.",
  ],
} as const

function failure(field: keyof typeof errors) {
  const [message, next] = errors[field]
  return new Diagnostic({
    code: field === "docker" ? "VerifyRunnerUnavailable" : "VerifyOffline",
    phase: "chrome",
    target: "chrome",
    field,
    message,
    next,
  })
}

// Writing screenshots into the source inventory would invalidate the very run
// that produced them. An empty baseline directory is still a protected input.
export function checkDestination(entry: string, destination: string, baselines?: string) {
  // Match the screenshot store's two system aliases on macOS. Reject links
  // anywhere else, including dangling links above a new destination.
  const absolute = resolve(destination)
  const output =
    process.platform === "darwin"
      ? absolute.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1")
      : absolute
  let anchor: string = sep
  for (const component of output.split(sep).filter(Boolean)) {
    const folder = join(anchor, component)
    const stat = lstatSync(folder, { throwIfNoEntry: false })
    if (!stat) break
    assert(stat.isDirectory())
    anchor = folder
  }
  assert(realpathSync(anchor) === anchor)
  accessSync(anchor, constants.W_OK | constants.X_OK)
  if (output === anchor) assert(!readdirSync(output).length)
  const root = realpathSync(dirname(entry))
  const [first] = relative(root, output).split(sep)
  assert(first === ".." || first === "test-results" || first === ".lapel")
  if (baselines) {
    const source = realpathSync(baselines)
    assert(
      output !== source && !output.startsWith(source + sep) && !source.startsWith(output + sep),
    )
  }
  return output
}

async function removeJob(local: string[], id: string) {
  assert(/^[a-f0-9]{64}$/.test(id))
  await command([...local, "rm", "--force", id], undefined, 10_000).catch(() => {
    throw failure("cleanup")
  })
}

async function createJob(local: string[], args: string[]) {
  const name = `lapel-offline-${crypto.randomUUID()}`
  const owner = crypto.randomUUID()
  try {
    const id = await command([
      ...local,
      "create",
      "--name",
      name,
      "--label",
      `lapel.offline=${owner}`,
      ...args,
    ])
    assert(/^[a-f0-9]{64}$/.test(id))
    return id
  } catch (error) {
    // The engine may have created a container before the CLI timed out. Never
    // repeat create or delete by name. Reconcile once against both fresh IDs.
    const match = await command(
      [
        ...local,
        "container",
        "ls",
        "--all",
        "--no-trunc",
        "--filter",
        `name=^/${name}$`,
        "--format",
        '{{.ID}} {{.Names}} {{.Label "lapel.offline"}}',
      ],
      undefined,
      5_000,
    ).catch(() => {
      throw failure("cleanup")
    })
    if (match) {
      const [id] = match.split(" ")
      if (!id || !/^[a-f0-9]{64}$/.test(id) || match !== `${id} ${name} ${owner}`)
        throw failure("cleanup")
      await removeJob(local, id)
    }
    throw error
  }
}

function offlineDiagnostic(error: Diagnostic) {
  const { code, next } = error.fields
  if (!next.includes("--runner")) return error
  const advice: Record<string, string> = {
    VerifyRunnerUnavailable:
      "Check Docker access and executable permissions in the temporary directory before retrying with --offline.",
    VerifyRunnerProtocol:
      "Check Docker, the three-minute deadline and verification output. Inspect the isolated session before repeating the command with --offline.",
    VerifyRunnerMismatch:
      "Check the named input and frozen dependencies. Repeat with --offline on a stable checkout.",
  }
  return new Diagnostic({
    ...error.fields,
    next: advice[code] ?? next.replaceAll("--runner", "--offline"),
  })
}

export function offlineVisuals(receipts: readonly TestReceipt[], options: OfflineOptions) {
  if (!options.captureFailures || !options.artifacts)
    assert(!receipts.some((receipt) => receipt.failures?.some((failure) => failure.visual)))
  const visuals = collectVisuals(receipts)
  assert(visuals.every((visual) => visual.persisted === Boolean(options.artifacts)))
  return visuals
}

// Resolve the project's Lapel from its working directory. A workspace bin link
// may not exist because source files arrive only after the offline job exists.
const worker = `entry=$(bun -p 'require.resolve("@lapeljs/core")' </dev/null)
exec bun "$(dirname "$entry")/cli/lapel.ts" verify-runner "$1"`

export async function runOffline(
  entry: string,
  options: OfflineOptions,
  inputs: RunnerInputs,
  catalog: Inspection,
  plan: VerificationPlan,
  artifactSha256: string,
  signal?: AbortSignal,
  dependencyDigest?: string,
) {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-offline-"))
  let field: keyof typeof errors = "project"
  try {
    const previous = stagePrevious(scratch.path, plan.affected.tests, options.previousZip)
    const { build, input, project, filter, checkInputs } = stageProject(
      entry,
      scratch.path,
      dependencyDigest,
    )
    field = "visuals"
    const artifacts =
      options.artifacts && checkDestination(entry, options.artifacts, options.baselines)
    const baselines = options.baselines ? join(scratch.path, "baselines") : undefined
    if (baselines && options.baselines) {
      await stageBaselines(options.baselines, baselines)
      chmodSync(baselines, 0o755)
      for (const file of readdirSync(baselines)) chmodSync(join(baselines, file), 0o644)
    }

    field = "docker"
    const docker = await localDocker(signal)
    field = "image"
    const image = await command(
      [
        ...docker,
        "build",
        "--builder",
        "default",
        "--quiet",
        "--file",
        join(import.meta.dir, "offline/Dockerfile"),
        "--build-arg",
        `BUN_VERSION=${Bun.version}`,
        "--build-arg",
        `PLAYWRIGHT_VERSION=${framework.dependencies.playwright}`,
        "--build-arg",
        `PROJECT=${filter}`,
        build,
      ],
      signal,
      600_000,
    )
    assert(/^sha256:[a-f0-9]{64}$/.test(image))
    checkInputs()
    field = "job"
    // Avoid injecting the user's configured proxy variables into the job.
    const local = [...docker, "--config", join(scratch.path, "docker")]
    signal?.throwIfAborted()
    // Do not interrupt create between the engine accepting the request and
    // receiving the immutable container ID needed for the finally block.
    const id = await createJob(local, [
      "--init",
      "-i",
      "--network",
      "none",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--shm-size",
      "1g",
      "-e",
      "LAPEL_TEST_NO_SANDBOX=1",
      ...(previous ? ["-e", "LAPEL_PREVIOUS_ZIP=/tmp/lapel-previous"] : []),
      ...(baselines ? ["-e", "LAPEL_BASELINES=/tmp/lapel-baselines"] : []),
      ...(artifacts ? ["-e", "LAPEL_ARTIFACTS=/tmp/lapel-artifacts"] : []),
      ...(artifacts && options.captureFailures ? ["-e", "LAPEL_CAPTURE_FAILURES=1"] : []),
      "-w",
      join("/project", project),
      image,
      "timeout",
      "--kill-after=3s",
      "165s",
      "sh",
      "-ec",
      worker,
      "lapel",
      basename(entry),
    ])
    try {
      await command([...local, "cp", `${input}/.`, `${id}:/project/`], signal)
      if (previous) await command([...local, "cp", previous, `${id}:/tmp/lapel-previous`], signal)
      if (baselines)
        await command([...local, "cp", baselines, `${id}:/tmp/lapel-baselines`], signal)

      const adapter = join(scratch.path, "runner")
      const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`
      writeFileSync(
        adapter,
        `#!/bin/sh\nexec ${local.map(quote).join(" ")} start --attach --interactive ${id}\n`,
        { mode: 0o700 },
      )
      const result = await runAdapter(adapter, inputs, catalog, plan, artifactSha256, signal)
      checkInputs()
      field = "visuals"
      const visuals = offlineVisuals(result.receipts, options)
      if (artifacts) {
        const output = join(scratch.path, "output")
        mkdirSync(output)
        await command([...local, "cp", `${id}:/tmp/lapel-artifacts/.`, output], signal)
        await exportVisuals(output, artifacts, visuals, baselines, result.receipts)
      }
      return result
    } finally {
      await removeJob(local, id)
    }
  } catch (error) {
    if (error instanceof Diagnostic) throw offlineDiagnostic(error)
    throw failure(field)
  }
}
