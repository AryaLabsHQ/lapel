import { Console, Effect, Option } from "effect"
import { CliError, Command, Flag } from "effect/cli"
import { targetLabels } from "../target.ts"
import { ensureEnvironment, environmentDigest, environmentIdentity } from "./offline/environment.ts"
import {
  containersUsing,
  type EnvironmentTarget,
  environmentTargets,
  type Image,
  imageIds,
  imageLabel,
  inspectImages,
  lapelImage,
  localDocker,
  recentlyUsed,
  removeImage,
} from "./offline/images.ts"
import { Diagnostic } from "./protocol.ts"
import { emit, report } from "./report.ts"

const note =
  "Images built by earlier Lapel versions carry no lapel.browsers label and are left alone. Docker's build cache and Playwright's browser cache are never touched."

interface Issue {
  readonly code: string
  readonly phase: "browsers"
  readonly message: string
  readonly next: string
  readonly target?: EnvironmentTarget
}

function issue(code: string, message: string, next: string): Issue {
  return { code, phase: "browsers", message, next }
}

async function connect(signal?: AbortSignal) {
  try {
    return await localDocker(signal)
  } catch {
    throw new Diagnostic(
      issue(
        "BrowsersUnavailable",
        "A local Docker engine is unavailable.",
        "Start Docker with a local Unix socket and verify docker context inspect.",
      ),
    )
  }
}

// Where Playwright keeps the browsers for local runs. Never removed, never measured.
function playwrightCache() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return "$PLAYWRIGHT_BROWSERS_PATH"
  if (process.platform === "darwin") return "~/Library/Caches/ms-playwright"
  return "~/.cache/ms-playwright"
}

export async function installBrowsers(targets: readonly EnvironmentTarget[], signal?: AbortSignal) {
  const docker = await connect(signal)
  const environments = []
  const diagnostics: Issue[] = []
  for (const target of targets) {
    signal?.throwIfAborted()
    const { version, inputs: digest, name } = environmentIdentity(target)
    const environment = { target, version, digest, name }
    try {
      const { id, built } = await ensureEnvironment(docker, target, signal)
      const [image] = await inspectImages(docker, [id])
      const status = built ? "built" : "ready"
      environments.push({ ...environment, status, id, bytes: image?.Size })
    } catch {
      signal?.throwIfAborted()
      environments.push({ ...environment, status: "failed" })
      diagnostics.push({
        ...issue(
          "BrowsersInstall",
          `Docker could not build the ${targetLabels[target]} environment.`,
          "Check network access, free disk space and the Docker engine, then run the command again.",
        ),
        target,
      })
    }
  }
  return {
    ok: !diagnostics.length,
    ...(diagnostics.length && { code: "BrowsersInstall" }),
    environments,
    diagnostics,
  }
}

async function describe(docker: readonly string[], image: Image) {
  const info = lapelImage(image)
  if (!info) return
  const { kind, target, version, inputs: digest, tags, foreign } = info
  return {
    id: image.Id,
    kind,
    target,
    version,
    digest,
    bytes: image.Size,
    current: kind === "environment" && environmentDigest(target) === digest,
    inUse: await containersUsing(docker, image.Id, info),
    recent: await recentlyUsed(docker, image),
    tags,
    tagged: foreign.length > 0,
  }
}

type Entry = NonNullable<Awaited<ReturnType<typeof describe>>>

async function inventory(docker: readonly string[]) {
  try {
    const images = await inspectImages(docker, await imageIds(docker, `label=${imageLabel}`))
    const entries: Entry[] = []
    for (const image of images) {
      const entry = await describe(docker, image)
      if (entry) entries.push(entry)
    }
    return entries
  } catch {
    throw new Diagnostic(
      issue(
        "BrowsersList",
        "Docker could not list Lapel's images.",
        "Check the local Docker engine and run the command again.",
      ),
    )
  }
}

const summary = ({ id, kind, target, version, bytes }: Entry) => ({
  id,
  kind,
  target,
  version,
  bytes,
})

export async function listBrowsers(signal?: AbortSignal) {
  const entries = await inventory(await connect(signal))
  return {
    ok: true,
    environments: entries
      .filter(({ kind }) => kind === "environment")
      .map((entry) => ({
        ...summary(entry),
        digest: entry.digest,
        status: entry.current ? "current" : "outdated",
        inUse: entry.inUse,
      })),
    leftovers: entries
      .filter(({ kind }) => kind !== "environment")
      .map((entry) => ({ ...summary(entry), inUse: entry.inUse })),
    playwrightCache: playwrightCache(),
    note,
  }
}

function keepReason({ current, inUse, tagged, recent }: Entry) {
  if (current) return "current"
  if (inUse) return "in-use"
  if (tagged) return "tagged"
  if (recent) return "recent"
}

type Removal =
  | { readonly status: "removed" }
  | { readonly status: "kept"; readonly reason: string }
  | { readonly status: "failed"; readonly reason: "engine" | "refused" | "unconfirmed" }

async function remove(docker: readonly string[], listed: Entry): Promise<Removal> {
  const present = async () => (await imageIds(docker, `label=${imageLabel}`)).includes(listed.id)
  let entry: Entry | undefined
  try {
    if (!(await present())) return { status: "kept", reason: "gone" }
    // The list is old by now. Decide again from what this ID is at this moment.
    const [image] = await inspectImages(docker, [listed.id])
    entry = image?.Id === listed.id ? await describe(docker, image) : undefined
  } catch {
    return { status: "failed", reason: "engine" }
  }
  if (!entry || entry.kind !== listed.kind || entry.digest !== listed.digest)
    return { status: "kept", reason: "changed" }
  const reason = keepReason(entry)
  if (reason) return { status: "kept", reason }
  try {
    // Interrupted runs can leave several of their own names on one image, and an ID with
    // more than one name cannot be removed without force. These names are unique to Lapel.
    for (const tag of entry.tags.slice(1)) await removeImage(docker, tag)
    await removeImage(docker, entry.id)
    return { status: "removed" }
  } catch {
    // Never repeat a removal. Look once for what actually happened.
    try {
      return (await present()) ? { status: "failed", reason: "refused" } : { status: "removed" }
    } catch {
      return { status: "failed", reason: "unconfirmed" }
    }
  }
}

export async function pruneBrowsers(apply: boolean, signal?: AbortSignal) {
  const docker = await connect(signal)
  const entries = await inventory(docker)
  // Project layers go first. Some engines refuse to remove an image that has them on top.
  entries.sort((a, b) => Number(a.kind === "environment") - Number(b.kind === "environment"))
  const kept: (ReturnType<typeof summary> & { reason: string })[] = []
  const removable: (Entry & { reason: "outdated" | "leftover" })[] = []
  for (const entry of entries) {
    const reason = keepReason(entry)
    if (reason) kept.push({ ...summary(entry), reason })
    else
      removable.push({ ...entry, reason: entry.kind === "environment" ? "outdated" : "leftover" })
  }
  if (!apply)
    return {
      ok: true,
      applied: false,
      remove: removable.map((entry) => ({ ...summary(entry), reason: entry.reason })),
      kept,
      note,
    }
  const removed: ReturnType<typeof summary>[] = []
  const failed: (ReturnType<typeof summary> & { reason: string })[] = []
  for (const entry of removable) {
    signal?.throwIfAborted()
    const result = await remove(docker, entry)
    if (result.status === "removed") removed.push(summary(entry))
    else if (result.status === "kept") kept.push({ ...summary(entry), reason: result.reason })
    else failed.push({ ...summary(entry), reason: result.reason })
  }
  return {
    ok: !failed.length,
    ...(failed.length && { code: "BrowsersPruneIncomplete" }),
    applied: true,
    removed,
    kept,
    failed,
    diagnostics: failed.length
      ? [
          issue(
            "BrowsersPruneIncomplete",
            `Docker did not confirm removal of ${failed.length} of ${removable.length} images.`,
            "Run bun lapel browsers list to see what is left, then check the Docker engine.",
          ),
        ]
      : [],
    note,
  }
}

function size(bytes: number | undefined) {
  if (bytes === undefined) return ""
  return bytes < 1e9 ? `${(bytes / 1e6).toFixed(0)} MB` : `${(bytes / 1e9).toFixed(2)} GB`
}

interface Row {
  readonly target: EnvironmentTarget
  readonly version: string
  readonly kind?: string
  readonly status?: string
  readonly reason?: string
  readonly bytes?: number | undefined
  readonly inUse?: boolean
  readonly id?: string
}

function rows(title: string, items: readonly Row[]) {
  if (!items.length) return []
  return [
    title,
    ...items.map((item) =>
      [
        " ",
        item.kind,
        item.target,
        item.version,
        item.status,
        item.reason,
        size(item.bytes),
        item.inUse ? "in use" : undefined,
        item.id,
      ]
        .filter(Boolean)
        .join("  "),
    ),
  ]
}

const json = Flag.Boolean("json").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Emit machine-readable JSON"),
)

function output<A extends { ok: boolean }>(
  asJson: boolean,
  run: (signal?: AbortSignal) => Promise<A>,
  describeText: (result: A) => readonly string[],
) {
  if (asJson) return report("browsers", true, run)
  return Effect.tryPromise({
    try: (signal) => run(signal),
    catch: (cause) =>
      new CliError.UserError({
        cause,
        ...(cause instanceof Diagnostic && {
          userMessage: `${cause.fields.message}\n${cause.fields.next}`,
        }),
      }),
  }).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Console.log(describeText(result).join("\n"))
        : // Failures keep the structured report, which names what was and wasn't done.
          emit("browsers", false, result),
    ),
  )
}

const install = Command.make(
  "install",
  {
    target: Flag.Literals("target", environmentTargets).pipe(
      Flag.optional,
      Flag.withDescription("Build one environment, both by default"),
    ),
    json,
  },
  ({ target, json }) =>
    output(
      json,
      (signal) =>
        installBrowsers(
          Option.match(target, {
            onNone: () => environmentTargets,
            onSome: (name) => [name],
          }),
          signal,
        ),
      (result) => rows("Environments", result.environments),
    ),
).pipe(Command.withDescription("Build the pinned offline browser environments ahead of time"))

const list = Command.make("list", { json }, ({ json }) =>
  output(json, listBrowsers, (result) => [
    ...rows("Environments", result.environments),
    ...rows("Leftover images", result.leftovers),
    ...(result.environments.length || result.leftovers.length ? [] : ["No Lapel images."]),
    `Playwright's browsers  ${result.playwrightCache}`,
    result.note,
  ]),
).pipe(Command.withDescription("List Lapel's Docker images"))

const prune = Command.make(
  "prune",
  {
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Remove the listed images. Without it, nothing is removed"),
    ),
    json,
  },
  ({ yes, json }) =>
    output(
      json,
      (signal) => pruneBrowsers(yes, signal),
      (result) => [
        ...("remove" in result ? rows("Would remove", result.remove) : []),
        ...("removed" in result ? rows("Removed", result.removed) : []),
        ...rows("Kept", result.kept),
        ...("remove" in result && result.remove.length ? ["Run with --yes to remove them."] : []),
        ...(("remove" in result ? result.remove : result.removed).length
          ? []
          : ["Nothing to remove."]),
        result.note,
      ],
    ),
).pipe(Command.withDescription("Remove outdated environments and leftover images"))

export const browsers = Command.make("browsers").pipe(
  Command.withDescription("Manage the Docker environments for offline verification"),
  Command.withSubcommands([install, list, prune]),
)
