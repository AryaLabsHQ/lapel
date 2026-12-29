import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// A stateful stand-in for the docker CLI. Tests never see the machine's images: the
// script is the only `docker` on their PATH, and everything it knows is in one file.

export interface FakeImage {
  id: string
  tags: string[]
  labels: Record<string, string>
  size: number
  created?: string
}

export interface FakeContainer {
  id: string
  image: string
  labels: Record<string, string>
}

/** Runs before the command whose arguments contain `on`, once, at its `nth` match. */
export interface FakeHook {
  on: string
  nth?: number
  /** Fail this command only. */
  fail?: boolean
  /** Fail this and every later command, like an engine that stopped. */
  die?: boolean
  /** Hang until killed, after applying the command. */
  hang?: boolean
  container?: string
  drop?: string
  tag?: [string, string]
  relabel?: [string, Record<string, string>]
  /** Report a different ID when this one is inspected. */
  alias?: [string, string]
}

export interface FakeState {
  images: FakeImage[]
  containers: FakeContainer[]
  hooks: (FakeHook & { seen?: number; spent?: boolean })[]
  dead?: boolean
}

export const fakeId = (character: string) => `sha256:${character.repeat(64)}`

export function fakeDocker(dir: string, initial: Partial<FakeState> = {}) {
  const file = join(dir, "docker-state.json")
  const log = join(dir, "docker-log")
  const state: FakeState = { images: [], containers: [], hooks: [], ...initial }
  writeFileSync(file, JSON.stringify(state))
  writeFileSync(log, "")
  writeFileSync(
    join(dir, "docker"),
    `#!${process.execPath}
import { run } from ${JSON.stringify(import.meta.filename)}
await run(${JSON.stringify(file)}, ${JSON.stringify(log)}, process.argv.slice(2))
`,
    { mode: 0o700 },
  )
  return {
    state: (): FakeState => JSON.parse(readFileSync(file, "utf8")),
    update(change: (state: FakeState) => void) {
      const next: FakeState = JSON.parse(readFileSync(file, "utf8"))
      change(next)
      writeFileSync(file, JSON.stringify(next))
    },
    log: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
  }
}

function values(args: readonly string[], flag: string) {
  return args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []))
}

function matches(labels: Record<string, string>, filter: string) {
  const [key = "", value] = filter.slice("label=".length).split("=")
  return value === undefined ? key in labels : labels[key] === value
}

export async function run(file: string, log: string, argv: string[]) {
  const { appendFileSync } = await import("node:fs")
  // The client flags before the subcommand are not interesting here.
  const args = [...argv]
  while (args[0] === "--host" || args[0] === "--config") args.splice(0, 2)
  const line = args.join(" ")
  appendFileSync(log, `${line}\n`)
  const state: FakeState = JSON.parse(readFileSync(file, "utf8"))
  const save = () => writeFileSync(file, JSON.stringify(state))
  const fail = (message = "fake docker failure"): never => {
    save()
    console.error(message)
    process.exit(1)
  }
  let hang = false
  for (const hook of state.hooks) {
    if (hook.spent || !line.includes(hook.on)) continue
    hook.seen = (hook.seen ?? 0) + 1
    if (hook.seen < (hook.nth ?? 1)) continue
    hook.spent = true
    if (hook.die) state.dead = true
    if (hook.container)
      state.containers.push({ id: "c".repeat(64), image: hook.container, labels: {} })
    if (hook.drop) state.images = state.images.filter((image) => image.id !== hook.drop)
    if (hook.tag) state.images.find((image) => image.id === hook.tag?.[0])?.tags.push(hook.tag[1])
    const relabelled = state.images.find((image) => image.id === hook.relabel?.[0])
    if (relabelled && hook.relabel) relabelled.labels = hook.relabel[1]
    if (hook.alias) {
      // Everything about the answer matches, except the ID that was asked for.
      const [from, to] = hook.alias
      const image = state.images.find((item) => item.id === from)
      if (!image) fail("No such image")
      else {
        const { tags, labels } = image
        const answer = { Id: to, RepoTags: tags, Size: 1, Config: { Labels: labels } }
        console.log(JSON.stringify(answer))
        state.images.push({ ...image, id: to })
      }
      return save()
    }
    hang = !!hook.hang
    if (hook.fail) fail()
  }
  if (state.dead) fail("engine stopped")

  const find = (reference: string) =>
    state.images.find((image) => image.id === reference || image.tags.includes(reference))
  const used = (id: string) => state.containers.some((container) => container.image === id)

  if (line.startsWith("context inspect")) console.log("unix:///tmp/fake.sock")
  else if (line.startsWith("image ls")) {
    const filters = values(args, "--filter")
    for (const image of state.images) {
      const kept = filters.every((filter) =>
        filter.startsWith("label=")
          ? matches(image.labels, filter)
          : image.tags.includes(filter.slice("reference=".length)),
      )
      if (kept) console.log(image.id)
    }
  } else if (line.startsWith("image inspect")) {
    for (const reference of args.slice(args.indexOf("--format") + 2)) {
      const image = find(reference) ?? fail("No such image")
      console.log(
        JSON.stringify({
          Id: image.id,
          RepoTags: image.tags,
          Size: image.size,
          ...(image.created && { Created: image.created }),
          Config: { Labels: image.labels },
        }),
      )
    }
  } else if (line.startsWith("image rm")) {
    const reference = args.at(-1) ?? ""
    const image = find(reference) ?? fail("No such image")
    const byName = image.id !== reference
    if (!byName && image.tags.length > 1) fail("image is referenced in multiple repositories")
    if (byName && image.tags.length > 1) image.tags = image.tags.filter((tag) => tag !== reference)
    else {
      if (used(image.id)) fail("image is being used by a container")
      state.images = state.images.filter((item) => item !== image)
    }
  } else if (line.startsWith("ps ")) {
    const [filter = ""] = values(args, "--filter")
    for (const container of state.containers) {
      const kept = filter.startsWith("ancestor=")
        ? container.image === filter.slice("ancestor=".length)
        : matches(container.labels, filter)
      if (kept) console.log(container.id)
    }
  } else if (args[0] === "build") {
    // Equal inputs give an equal image, whatever name the build asks for.
    const [dockerfile = ""] = values(args, "--file")
    const context = args.at(-1) ?? ""
    const hasher = new Bun.CryptoHasher("sha256")
    hasher.update(readFileSync(dockerfile))
    const inputs = [...values(args, "--build-arg"), ...values(args, "--label")]
    hasher.update(JSON.stringify([...inputs, ...values(args, "--target")]))
    for (const name of new Bun.Glob("**/*").scanSync({ cwd: context, dot: true }))
      if (name !== "docker" && !name.startsWith("docker-"))
        hasher.update(name).update(readFileSync(join(context, name)))
    const id = `sha256:${hasher.digest("hex")}`
    const labels = Object.fromEntries(
      values(args, "--label").map((label) => label.split("=") as [string, string]),
    )
    const image = find(id) ?? { id, tags: [], labels, size: 1_000_000 }
    for (const tag of values(args, "--tag")) {
      for (const other of state.images) other.tags = other.tags.filter((item) => item !== tag)
      image.tags.push(tag)
    }
    if (!state.images.includes(image)) state.images.push(image)
    console.log(id)
  } else if (line.startsWith("create ")) {
    const image = args.find((arg) => arg.startsWith("sha256:")) ?? fail("No image")
    const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")
    state.containers.push({ id, image, labels: find(image)?.labels ?? {} })
    console.log(id)
  } else if (line.startsWith("rm --force")) {
    state.containers = state.containers.filter((container) => container.id !== args.at(-1))
  } else if (line.startsWith("start ")) console.log("not a runner reply")
  else if (!line.startsWith("cp ") && !line.startsWith("container ls")) fail("unexpected command")
  save()
  if (hang) await Bun.sleep(60_000)
}
