import { expect, test } from "bun:test"
import {
  cpSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { environmentDigest, firefoxVersion, type Pins } from "../../src/cli/offline/environment.ts"
import type { EnvironmentTarget } from "../../src/cli/offline/images.ts"
import { type FakeHook, type FakeImage, type FakeState, fakeDocker, fakeId } from "./fake-docker.ts"

const packageRoot = resolve(import.meta.dir, "../..")

function scratch() {
  return mkdtempDisposableSync(join(realpathSync(tmpdir()), "lapel-browsers-"))
}

function invoke(dir: string, args: string[], cli = join(packageRoot, "src/cli/lapel.ts")) {
  const result = Bun.spawnSync([process.execPath, cli, "browsers", ...args, "--json"], {
    cwd: dir,
    env: { PATH: dir, HOME: dir },
  })
  const output = result.stdout.toString()
  expect(result.stderr.toString(), output).toBe("")
  const report = JSON.parse(output)
  expect(report).toMatchObject({ schemaVersion: 1, command: "browsers" })
  expect(result.exitCode, output).toBe(report.ok ? 0 : 1)
  return report
}

const current = {
  chrome: environmentDigest("chrome"),
  firefox: environmentDigest("firefox"),
}
const outdated = "0".repeat(64)

function labels(kind: string, target: EnvironmentTarget, inputs: string) {
  return {
    "lapel.browsers": kind,
    "lapel.browsers.target": target,
    "lapel.browsers.inputs": inputs,
    "lapel.browsers.version": target === "chrome" ? "161.0.1.2" : "162.0.2",
  }
}

function image(
  character: string,
  tags: string[],
  imageLabels: Record<string, string> = {},
): FakeImage {
  return { id: fakeId(character), tags, labels: imageLabels, size: 1_000 }
}

function environment(
  character: string,
  target: EnvironmentTarget,
  inputs: string,
  ...more: string[]
) {
  const name = `lapel-browsers:${target}-${inputs}`
  return image(character, [name, ...more], labels("environment", target, inputs))
}

function leftover(character: string, kind: "project" | "harness", tags?: string[]) {
  return image(
    character,
    tags ?? [`lapel-${kind}:run-${character}`],
    labels(kind, "chrome", current.chrome),
  )
}

const container = (of: FakeImage) => ({ id: "f".repeat(64), image: of.id, labels: of.labels })

// Everything the CLI may run against a user's machine. No broad or forced removal.
function assertNarrow(log: readonly string[]) {
  for (const line of log) {
    expect(line).not.toMatch(/^(system|image|builder|buildx|container|volume) prune/)
    if (line.startsWith("image rm"))
      expect(line).toMatch(
        /^image rm --no-prune (sha256:[a-f0-9]{64}|lapel-(project|harness):\S+)$/,
      )
  }
}

const removals = (log: readonly string[]) => log.filter((line) => line.startsWith("image rm"))

function mixed() {
  const ready = environment("a", "chrome", current.chrome)
  const old = environment("b", "chrome", outdated)
  const busy = leftover("c", "project")
  // Labels that don't hold up. None of these is Lapel's to list or remove.
  const forged = [
    image("d", [], labels("yes", "chrome", outdated)),
    // Built by someone else from an environment: the labels come along, the name does not.
    image("e", ["team/base:1"], labels("environment", "chrome", outdated)),
    image("1", [], labels("environment", "chrome", outdated)),
    image("2", [`lapel-browsers:chrome-${"9".repeat(64)}`], labels("environment", "chrome", "abc")),
    image("3", []),
    image("4", [`lapel-browsers:chrome-${outdated}`]),
  ]
  // Carries Lapel's labels and a name someone else gave it.
  const kept = leftover("5", "project", ["mine:latest"])
  const spare = leftover("6", "harness")
  return { ready, old, busy, forged, kept, spare }
}

test("list shows only images that hold up as Lapel's, with their state and use", () => {
  using temp = scratch()
  const { ready, old, busy, forged, kept, spare } = mixed()
  const docker = fakeDocker(temp.path, {
    images: [ready, old, busy, ...forged, kept, spare],
    containers: [container(busy)],
  })
  const report = invoke(temp.path, ["list"])
  expect(report).toMatchObject({ ok: true })
  expect(report.environments).toEqual([
    // A container of a project layer counts as use of the environment under it.
    expect.objectContaining({ id: ready.id, status: "current", inUse: true, bytes: 1_000 }),
    expect.objectContaining({ id: old.id, status: "outdated", inUse: false, target: "chrome" }),
  ])
  expect(report.leftovers).toEqual([
    expect.objectContaining({ id: busy.id, kind: "project", inUse: true }),
    expect.objectContaining({ id: kept.id, inUse: false }),
    expect.objectContaining({ id: spare.id, kind: "harness", inUse: false }),
  ])
  expect(report.playwrightCache).toContain("ms-playwright")
  expect(report.note).toContain("earlier Lapel versions")
  expect(removals(docker.log())).toEqual([])
})

test("prune removes nothing without --yes, then only unused images by ID", () => {
  using temp = scratch()
  const { ready, old, busy, forged, kept, spare } = mixed()
  const images = [ready, old, busy, ...forged, kept, spare]
  const docker = fakeDocker(temp.path, { images, containers: [container(busy)] })

  const plan = invoke(temp.path, ["prune"])
  expect(plan).toMatchObject({ ok: true, applied: false })
  expect(plan.remove.map((item: { id: string; reason: string }) => [item.id, item.reason])).toEqual(
    [
      [spare.id, "leftover"],
      [old.id, "outdated"],
    ],
  )
  expect(plan.kept.map((item: { id: string; reason: string }) => [item.id, item.reason])).toEqual([
    [busy.id, "in-use"],
    [kept.id, "tagged"],
    [ready.id, "current"],
  ])
  expect(removals(docker.log())).toEqual([])
  expect(docker.state().images).toHaveLength(images.length)

  const applied = invoke(temp.path, ["prune", "--yes"])
  expect(applied).toMatchObject({ ok: true, applied: true, failed: [] })
  expect(applied.removed.map((item: { id: string }) => item.id)).toEqual([spare.id, old.id])
  expect(docker.state().images.map((item) => item.id)).toEqual(
    images.filter((item) => item !== old && item !== spare).map((item) => item.id),
  )
  expect(removals(docker.log())).toEqual([
    `image rm --no-prune ${spare.id}`,
    `image rm --no-prune ${old.id}`,
  ])
  assertNarrow(docker.log())
})

test("prune drops the extra names of interrupted runs before removing the ID", () => {
  using temp = scratch()
  const twice = leftover("c", "project", ["lapel-project:one", "lapel-project:two"])
  const docker = fakeDocker(temp.path, { images: [twice] })
  expect(invoke(temp.path, ["prune", "--yes"]).removed).toHaveLength(1)
  expect(docker.state().images).toEqual([])
  expect(removals(docker.log())).toEqual([
    "image rm --no-prune lapel-project:two",
    `image rm --no-prune ${twice.id}`,
  ])
})

const minutes = (count: number) => Date.now() - count * 60_000
const run = (started: number) => `lapel-project:${Bun.randomUUIDv7("hex", started)}`

test("prune keeps an image that a run has just built and not started yet", () => {
  using temp = scratch()
  const old = new Date(minutes(9_000)).toISOString()
  const layer = (character: string, inputs: string, ...tags: string[]) => ({
    ...image(character, tags, labels("project", "chrome", inputs)),
    created: old,
  })
  // A build from cache keeps the date of the first build. Only the run's name is new.
  const cached = layer("1", outdated, run(minutes(300)), run(minutes(5)))
  const past = layer("2", current.chrome, run(minutes(61)))
  const unnamed = { ...layer("3", current.chrome), created: new Date(minutes(5)).toISOString() }
  const under = environment("4", "chrome", outdated)
  const other = environment("5", "firefox", outdated.replace("0", "1"))
  const docker = fakeDocker(temp.path, { images: [cached, past, unnamed, under, other] })
  const report = invoke(temp.path, ["prune", "--yes"])
  expect(report).toMatchObject({ ok: true, failed: [] })
  expect(report.removed.map((item: { id: string }) => item.id)).toEqual([past.id, other.id])
  expect(report.kept.map((item: { id: string; reason: string }) => [item.id, item.reason])).toEqual(
    [cached, unnamed, under].map(({ id }) => [id, "recent"]),
  )
  assertNarrow(docker.log())
})

test("prune keeps an image that a run builds again between list and remove", () => {
  using temp = scratch()
  const layer = leftover("c", "project")
  const docker = fakeDocker(temp.path, {
    images: [layer],
    hooks: [{ on: `{{json .}} ${layer.id}`, nth: 2, tag: [layer.id, run(Date.now())] }],
  })
  const report = invoke(temp.path, ["prune", "--yes"])
  expect(report.kept).toContainEqual(expect.objectContaining({ id: layer.id, reason: "recent" }))
  expect(removals(docker.log())).toEqual([])
})

const target = environment("b", "chrome", outdated)
// The second inspection that names this image first is the recheck before removal.
const recheck = `{{json .}} ${target.id}`
const changes: [string, FakeHook, string][] = [
  ["a container appears", { on: recheck, container: target.id }, "in-use"],
  [
    "its labels no longer hold",
    { on: recheck, relabel: [target.id, labels("project", "chrome", outdated)] },
    "changed",
  ],
  ["the ID resolves to another image", { on: recheck, alias: [target.id, fakeId("9")] }, "changed"],
  ["a user tags it", { on: recheck, tag: [target.id, "mine:keep"] }, "tagged"],
  [
    "it disappears",
    { on: "image ls --no-trunc --quiet --filter label=lapel.browsers", nth: 2, drop: target.id },
    "gone",
  ],
]

test.each(changes)("an image is kept when %s between list and remove", (_, hook, reason) => {
  using temp = scratch()
  const docker = fakeDocker(temp.path, {
    images: [environment("a", "chrome", current.chrome), structuredClone(target)],
    hooks: [{ ...hook }],
  })
  const report = invoke(temp.path, ["prune", "--yes"])
  expect(report).toMatchObject({ ok: true, removed: [], failed: [] })
  expect(report.kept).toContainEqual(expect.objectContaining({ id: target.id, reason }))
  expect(docker.state().hooks[0]?.spent).toBeTrue()
  expect(removals(docker.log())).toEqual([])
})

test.each<[string, FakeHook, string[], [string, string][]]>([
  [
    "a refused removal",
    { on: `image rm --no-prune ${fakeId("b")}`, fail: true },
    ["c", "d"],
    [["b", "refused"]],
  ],
  [
    "an engine that stops midway",
    { on: `image rm --no-prune ${fakeId("b")}`, die: true },
    ["c"],
    [
      ["b", "unconfirmed"],
      ["d", "engine"],
    ],
  ],
  [
    "a removal that reports failure after succeeding",
    { on: `image rm --no-prune ${fakeId("b")}`, drop: fakeId("b"), fail: true },
    ["c", "b", "d"],
    [],
  ],
])("prune reports %s honestly", (_, hook, removed, failed) => {
  using temp = scratch()
  const docker = fakeDocker(temp.path, {
    images: [
      environment("b", "chrome", outdated),
      leftover("c", "project"),
      environment("d", "firefox", outdated),
    ],
    hooks: [{ ...hook }],
  })
  const report = invoke(temp.path, ["prune", "--yes"])
  expect(report.removed.map((item: { id: string }) => item.id)).toEqual(removed.map(fakeId))
  expect(
    report.failed.map((item: { id: string; reason: string }) => [item.id, item.reason]),
  ).toEqual(failed.map(([character, reason]) => [fakeId(character), reason]))
  expect(report.ok).toBe(!failed.length)
  if (failed.length) {
    expect(report.code).toBe("BrowsersPruneIncomplete")
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "BrowsersPruneIncomplete", phase: "browsers" }),
    )
  }
  // Each removal is attempted once, whatever it answered.
  expect(removals(docker.log()).filter((line) => line.endsWith(fakeId("b")))).toHaveLength(1)
  assertNarrow(docker.log())
})

test.each<[string, Partial<FakeState>, string]>([
  ["context inspect", { hooks: [{ on: "context inspect", fail: true }] }, "BrowsersUnavailable"],
  ["image ls", { hooks: [{ on: "image ls", fail: true }] }, "BrowsersList"],
])("a failing %s has a stable code", (_, state, code) => {
  using temp = scratch()
  fakeDocker(temp.path, state)
  for (const args of [["list"], ["prune", "--yes"]]) {
    fakeDocker(temp.path, structuredClone(state))
    expect(invoke(temp.path, args)).toMatchObject({ ok: false, code, phase: "browsers" })
  }
})

test("install builds each environment once, names it by its inputs and reports failures", () => {
  using temp = scratch()
  const docker = fakeDocker(temp.path)
  const first = invoke(temp.path, ["install"])
  expect(first).toMatchObject({
    ok: true,
    environments: [
      { target: "chrome", status: "built", digest: current.chrome, bytes: 1_000_000 },
      { target: "firefox", status: "built", digest: current.firefox, version: firefoxVersion },
    ],
  })
  for (const { id, name, target, digest } of first.environments) {
    expect(name).toBe(`lapel-browsers:${target}-${digest}`)
    expect(docker.state().images).toContainEqual(expect.objectContaining({ id, tags: [name] }))
  }
  const builds = () => docker.log().filter((line) => line.startsWith("build "))
  expect(builds()).toHaveLength(2)
  for (const line of builds()) {
    expect(line).toContain("--label lapel.browsers=environment")
    expect(line).toContain("--provenance=false")
  }
  const again = invoke(temp.path, ["install"])
  expect(again.environments.map((item: { status: string }) => item.status)).toEqual([
    "ready",
    "ready",
  ])
  expect(again.environments.map((item: { id: string }) => item.id)).toEqual(
    first.environments.map((item: { id: string }) => item.id),
  )
  expect(builds()).toHaveLength(2)

  using broken = scratch()
  fakeDocker(broken.path, { hooks: [{ on: "ENGINE=firefox", fail: true }] })
  expect(invoke(broken.path, ["install"])).toMatchObject({
    ok: false,
    code: "BrowsersInstall",
    environments: [{ status: "built" }, { target: "firefox", status: "failed" }],
    diagnostics: [{ code: "BrowsersInstall", target: "firefox" }],
  })
  using one = scratch()
  fakeDocker(one.path)
  expect(invoke(one.path, ["install", "--target", "firefox"]).environments).toHaveLength(1)
})

test("a changed pin names a new environment, and each target ignores the other's browser", () => {
  const pins: Pins = {
    bun: "1.5.0",
    playwright: "1.66.1",
    firefox: firefoxVersion,
    dockerfile: Buffer.from("FROM scratch"),
    checksums: Buffer.from("checksum"),
  }
  const changed: [keyof Pins, Partial<Pins>, EnvironmentTarget[]][] = [
    ["bun", { bun: "1.5.1" }, ["chrome", "firefox"]],
    ["dockerfile", { dockerfile: Buffer.from("FROM other") }, ["chrome", "firefox"]],
    ["playwright", { playwright: "1.67.0" }, ["chrome"]],
    ["firefox", { firefox: "163.0" }, ["firefox"]],
    ["checksums", { checksums: Buffer.from("other") }, ["firefox"]],
  ]
  for (const [name, change, affected] of changed)
    for (const target of ["chrome", "firefox"] as const)
      expect(
        environmentDigest(target, { ...pins, ...change }) !== environmentDigest(target, pins),
        `${name} ${target}`,
      ).toBe(affected.includes(target))
})

test("the package's Firefox checksums match the repository's native harness", () => {
  const read = (path: string) => readFileSync(path, "utf8").trim().split("\n")
  const shipped = read(join(packageRoot, "src/cli/offline/firefox.sha512"))
  const harness = read(resolve(packageRoot, "../../tests/browser/firefox.sha512"))
  expect(shipped).toHaveLength(2)
  for (const line of shipped) {
    expect(line).toContain(`firefox-${firefoxVersion}.tar.xz`)
    expect(harness).toContain(line)
  }
})

test("an installed package finds every file its environments are built from", () => {
  using temp = scratch()
  const modules = join(temp.path, "node_modules")
  const installed = join(modules, "@lapeljs/core")
  mkdirSync(installed, { recursive: true })
  cpSync(join(packageRoot, "src"), join(installed, "src"), { recursive: true })
  cpSync(join(packageRoot, "package.json"), join(installed, "package.json"))
  for (const name of readdirSync(join(packageRoot, "node_modules")))
    if (!name.startsWith(".") && name !== "@lapeljs")
      symlinkSync(realpathSync(join(packageRoot, "node_modules", name)), join(modules, name))
  const docker = fakeDocker(temp.path)
  const report = invoke(temp.path, ["install"], join(installed, "src/cli/lapel.ts"))
  expect(report).toMatchObject({ ok: true })
  expect(docker.log().filter((line) => line.startsWith("build "))).toHaveLength(2)
  const packed = Bun.spawnSync([process.execPath, "pm", "pack", "--dry-run"], { cwd: packageRoot })
  for (const file of ["Dockerfile", "project.Dockerfile", "firefox.sha512"])
    expect(packed.stdout.toString()).toContain(`src/cli/offline/${file}`)
})
