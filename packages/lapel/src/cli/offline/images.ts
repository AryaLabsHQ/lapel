import assert from "node:assert/strict"
import { Schema } from "effect"

// The one place that names, labels, builds and removes Lapel's Docker images. The CLI
// and the repository's own harnesses share it, so no build leaves an anonymous image.

/** Every image Lapel builds carries this label, naming its kind. */
export const imageLabel = "lapel.browsers"

export const repositories = {
  environment: "lapel-browsers",
  project: "lapel-project",
  harness: "lapel-harness",
} as const
export type ImageKind = keyof typeof repositories

export const environmentTargets = ["chrome", "firefox"] as const
export type EnvironmentTarget = (typeof environmentTargets)[number]

export interface ImageIdentity {
  readonly kind: ImageKind
  readonly target: EnvironmentTarget
  /** SHA-256 of what the environment, or the harness, is built from. */
  readonly inputs: string
  readonly version: string
}

export interface BuildSpec {
  readonly file: string
  readonly context: string
  readonly stage?: string
  readonly args?: Readonly<Record<string, string>>
  readonly timeout?: number
  /** Repository scripts show the builder's errors. CLI reports never include them. */
  readonly stderr?: "inherit" | "ignore"
}

export async function command(
  args: string[],
  signal?: AbortSignal,
  timeout = 30_000,
  stderr: "inherit" | "ignore" = "ignore",
) {
  signal?.throwIfAborted()
  const { PATH, HOME, DOCKER_CONFIG, DOCKER_CONTEXT, DOCKER_HOST } = process.env
  const inspect = args[1] === "context"
  const proc = Bun.spawn(args, {
    cwd: "/",
    env: { PATH, HOME, DOCKER_CONFIG, ...(inspect && { DOCKER_CONTEXT, DOCKER_HOST }) },
    stdin: "ignore",
    stdout: "pipe",
    stderr,
    timeout,
    killSignal: "SIGKILL",
    ...(signal && { signal }),
  })
  const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  assert(code === 0 && !proc.signalCode)
  return output.trim()
}

export async function localDocker(signal?: AbortSignal, timeout?: number) {
  const bin = Bun.which("docker")
  assert(bin)
  const socket = await command(
    [bin, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    signal,
    timeout,
  )
  assert(/^unix:\/\/\/[^\r\n]+$/.test(socket))
  return [bin, "--host", socket]
}

const digestPattern = /^[a-f0-9]{64}$/
const imageId = /^sha256:[a-f0-9]{64}$/

export async function imageIds(docker: readonly string[], ...filters: string[]) {
  const output = await command([
    ...docker,
    "image",
    "ls",
    "--no-trunc",
    "--quiet",
    ...filters.flatMap((filter) => ["--filter", filter]),
  ])
  const ids = [...new Set(output.split("\n").filter(Boolean))]
  assert(ids.every((id) => imageId.test(id)))
  return ids
}

const Image = Schema.Struct({
  Id: Schema.String,
  RepoTags: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  Size: Schema.Number,
  Created: Schema.optionalKey(Schema.String),
  Config: Schema.Struct({
    Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  }),
})
export type Image = typeof Image.Type

export async function inspectImages(docker: readonly string[], ids: readonly string[]) {
  if (!ids.length) return []
  const output = await command([...docker, "image", "inspect", "--format", "{{json .}}", ...ids])
  const images = output.split("\n").map((line) => Schema.decodeUnknownSync(Image)(JSON.parse(line)))
  assert(images.length === ids.length)
  return images
}

export function environmentName(target: EnvironmentTarget, inputs: string) {
  return `${repositories.environment}:${target}-${inputs}`
}

/**
 * What the labels claim, when they are complete and consistent. Labels pass on to
 * images built from ours, so an environment also has to carry its own name, and
 * `foreign` lists names Lapel didn't give. Such an image is never removed.
 */
export function lapelImage(image: Image) {
  const labels = image.Config.Labels ?? {}
  const kind = (["environment", "project", "harness"] as const).find(
    (item) => item === labels[imageLabel],
  )
  const target = environmentTargets.find((item) => item === labels[`${imageLabel}.target`])
  const inputs = labels[`${imageLabel}.inputs`]
  const version = labels[`${imageLabel}.version`]
  if (!kind || !target || !inputs || !digestPattern.test(inputs)) return
  if (!version || !/^\d{1,4}(\.\d{1,6}){0,3}(?:[ab]\d{1,3}|esr)?$/.test(version)) return
  const tags = image.RepoTags ?? []
  const name = environmentName(target, inputs)
  if (kind === "environment" && !tags.includes(name)) return
  const foreign = tags.filter((tag) =>
    kind === "environment" ? tag !== name : !tag.startsWith(`${repositories[kind]}:`),
  )
  return { kind, target, inputs, version, tags, foreign }
}

// Longer than any build, and than the step from a finished build to its container.
const grace = 3_600_000
const isRecent = (time: number) => Math.abs(Date.now() - time) < grace

// A run's name is a UUIDv7, which starts with the time the run asked for its image. The
// engine's own date is no substitute: a build from cache keeps the first build's date.
function startedAt(name: string) {
  const [, time] = /:([\da-f]{8}-[\da-f]{4})-7[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/.exec(name) ?? []
  return time ? Number.parseInt(time.replace("-", ""), 16) : Number.NaN
}

/** A run may be about to start a container from this image, or still be building on it. */
export async function recentlyUsed(docker: readonly string[], image: Image) {
  const recent = ({ Created = "", RepoTags }: Image) =>
    isRecent(Date.parse(Created)) || !!RepoTags?.some((name) => isRecent(startedAt(name)))
  if (recent(image)) return true
  const info = lapelImage(image)
  if (info?.kind !== "environment") return false
  const layers = await imageIds(
    docker,
    `label=${imageLabel}=project`,
    `label=${imageLabel}.inputs=${info.inputs}`,
  )
  return (await inspectImages(docker, layers)).some(recent)
}

// Containers inherit image labels. The second query finds containers of images built
// on an environment even where the engine does not record that parent.
export async function containersUsing(
  docker: readonly string[],
  id: string,
  { kind, inputs }: Pick<ImageIdentity, "kind" | "inputs">,
) {
  const filters = [`ancestor=${id}`]
  if (kind === "environment") filters.push(`label=${imageLabel}.inputs=${inputs}`)
  for (const filter of filters) {
    if (await command([...docker, "ps", "--all", "--quiet", "--no-trunc", "--filter", filter]))
      return true
  }
  return false
}

// A removal by ID or by one of our unique names. Never forced, and never cascading
// to untagged parents, which this caller has not inspected.
export function removeImage(docker: readonly string[], reference: string) {
  return command([...docker, "image", "rm", "--no-prune", reference], undefined, 60_000)
}

export async function buildImage(
  docker: readonly string[],
  identity: ImageIdentity,
  tag: string,
  { file, context, stage, args = {}, timeout = 600_000, stderr }: BuildSpec,
  signal?: AbortSignal,
) {
  const { kind, target, inputs, version } = identity
  const labels = {
    [imageLabel]: kind,
    [`${imageLabel}.target`]: target,
    [`${imageLabel}.inputs`]: inputs,
    [`${imageLabel}.version`]: version,
  }
  const id = await command(
    [
      ...docker,
      "build",
      "--builder",
      "default",
      "--quiet",
      // Attestations carry build times, which would give equal inputs a new image.
      "--provenance=false",
      "--file",
      file,
      ...(stage ? ["--target", stage] : []),
      "--tag",
      tag,
      ...Object.entries(labels).flatMap(([name, value]) => ["--label", `${name}=${value}`]),
      ...Object.entries(args).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]),
      context,
    ],
    signal,
    timeout,
    stderr,
  )
  assert(imageId.test(id))
  return id
}

/** An image with a stable name, kept for later runs. Builds only when it is missing. */
export async function reusableImage(
  docker: readonly string[],
  identity: ImageIdentity,
  tag: string,
  spec: BuildSpec,
  signal?: AbortSignal,
) {
  const [existing] = await imageIds(
    docker,
    `reference=${tag}`,
    `label=${imageLabel}=${identity.kind}`,
    `label=${imageLabel}.inputs=${identity.inputs}`,
  )
  if (existing) return { id: existing, built: false }
  return { id: await buildImage(docker, identity, tag, spec, signal), built: true }
}

/**
 * An image that belongs to one run. Each run holds it by a name of its own, so two
 * runs that resolve to the same image ID cannot remove it from under each other.
 * Disposal never throws: it calls `onLeft` when the image could not be cleaned up.
 */
export async function runImage(
  docker: readonly string[],
  identity: ImageIdentity & { readonly kind: "project" | "harness" },
  spec: BuildSpec,
  signal?: AbortSignal,
  onLeft: () => void = () => {},
) {
  const existed = new Set(await imageIds(docker, `label=${imageLabel}`))
  const name = `${repositories[identity.kind]}:${Bun.randomUUIDv7()}`

  async function release() {
    try {
      // Look the image up by our name: an interrupted build may not have returned an ID.
      const [id] = await imageIds(docker, `reference=${name}`)
      if (!id) return
      const [image] = await inspectImages(docker, [id])
      assert(image && image.Id === id && lapelImage(image)?.kind === identity.kind)
      // Another run or a user holds it too. Give up only our own name.
      if (image.RepoTags?.some((tag) => tag !== name)) await removeImage(docker, name)
      // Older than this run, or in use: `browsers prune` removes it once unused.
      else if (!existed.has(id) && !(await containersUsing(docker, id, identity)))
        await removeImage(docker, id)
    } catch {
      onLeft()
    }
  }

  try {
    const id = await buildImage(docker, identity, name, spec, signal)
    return { id, [Symbol.asyncDispose]: release }
  } catch (error) {
    await release()
    throw error
  }
}

/** For repository scripts: Ctrl-C or termination aborts the work, so cleanup still runs. */
export async function interruptible<A>(run: (signal: AbortSignal) => Promise<A>) {
  const controller = new AbortController()
  let received: NodeJS.Signals | undefined
  const stop = (signal: NodeJS.Signals) => {
    received = signal
    controller.abort()
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  try {
    return await run(controller.signal)
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    // Exit the way the signal asked, now that the images are gone.
    if (received) process.kill(process.pid, received)
  }
}
