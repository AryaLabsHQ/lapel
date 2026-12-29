import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { type ImageIdentity, runImage } from "../../src/cli/offline/images.ts"
import { stagePrevious, stageProject } from "../../src/cli/offline/inputs.ts"
import { digest } from "../../src/cli/revision.ts"
import type { TestReceipt } from "../../src/cli/tests.ts"
import { type FakeImage, fakeDocker, fakeId } from "./fake-docker.ts"

function scratch() {
  return mkdtempDisposableSync(join(realpathSync(tmpdir()), "lapel-inputs-"))
}

function project(path: string, patch = "patches/dep.patch") {
  const root = join(path, "project")
  const app = join(root, "apps/extension")
  const entry = join(app, "extension.ts")
  mkdirSync(app, { recursive: true })
  mkdirSync(join(root, "packages/shared"), { recursive: true })
  mkdirSync(join(root, "patches"))
  const patchedDependencies = { "dep@1.0.0": patch }
  const workspaces = {
    "": { name: "root" },
    "apps/extension": { name: "extension" },
    "packages/shared": { name: "shared" },
  }
  writeFileSync(
    join(root, "bun.lock"),
    "// private-lock-comment\n" +
      JSON.stringify({ lockfileVersion: 2, workspaces, patchedDependencies, packages: {} }),
  )
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "root",
      scripts: { prepare: "secret" },
      workspaces: ["apps/*", "packages/*"],
      patchedDependencies,
    }),
  )
  writeFileSync(join(app, "package.json"), JSON.stringify(workspaces["apps/extension"]))
  writeFileSync(
    join(root, "packages/shared/package.json"),
    JSON.stringify(workspaces["packages/shared"]),
  )
  writeFileSync(join(root, "packages/shared/data.ts"), "export const answer = 42")
  writeFileSync(join(root, "packages/shared/unrelated.ts"), "unused")
  writeFileSync(join(root, "tsconfig.base.json"), "{}")
  writeFileSync(join(app, ".env"), "secret")
  writeFileSync(join(root, ".npmrc"), "secret")
  writeFileSync(entry, 'import {answer} from "../../packages/shared/data.ts"')
  return { entry, root }
}

test("source inventory, original manifests and local fixtures stay out of the dependency build", () => {
  using temp = scratch()
  const { entry, root } = project(temp.path)
  writeFileSync(join(root, "patches/dep.patch"), "patch")
  const { build, input, filter, checkInputs } = stageProject(entry, temp.path)
  expect(filter).toBe("apps/extension")
  const files = Array.from(
    new Bun.Glob("**/*").scanSync({ cwd: build, dot: true, onlyFiles: true }),
  ).sort()
  expect(files).toEqual([
    "apps/extension/package.json",
    "bun.lock",
    "package.json",
    "packages/shared/package.json",
    "patches/dep.patch",
  ])
  expect(readFileSync(join(build, "package.json"), "utf8")).not.toContain("secret")
  expect(readFileSync(join(build, "bun.lock"), "utf8")).not.toContain("private-lock-comment")
  expect(readFileSync(join(input, "bun.lock"))).toEqual(readFileSync(join(root, "bun.lock")))
  expect(readFileSync(join(input, "apps/extension/extension.ts"))).toEqual(readFileSync(entry))
  expect(readFileSync(join(input, "packages/shared/data.ts"), "utf8")).toContain("42")
  expect(existsSync(join(input, "packages/shared/unrelated.ts"))).toBeFalse()
  expect(existsSync(join(input, "apps/extension/.env"))).toBeFalse()
  expect(existsSync(join(input, "tsconfig.base.json"))).toBeTrue()
  checkInputs()
  writeFileSync(join(root, "tsconfig.extra.json"), "{}")
  expect(checkInputs).toThrow("dependency inputs changed")
})

test("patch changes invalidate a staged install even with the same lockfile", () => {
  using temp = scratch()
  const { entry, root } = project(temp.path)
  writeFileSync(join(root, "patches/dep.patch"), "patch")
  const { checkInputs } = stageProject(entry, temp.path)
  writeFileSync(join(root, "patches/dep.patch"), "changed")
  expect(checkInputs).toThrow("dependency inputs changed")
})

test("dependency staging rejects links, private registries and escaping patch and source paths", () => {
  for (const name of ["../external.patch", ".env", "patches/linked.patch", "patches/dep.patch"]) {
    using temp = scratch()
    const { entry, root } = project(temp.path, name)
    writeFileSync(join(temp.path, "external.patch"), "private")
    symlinkSync(join(temp.path, "external.patch"), join(root, "patches/linked.patch"))
    writeFileSync(join(root, ".env"), "private")
    writeFileSync(join(root, "patches/dep.patch"), "patch")
    if (name === "patches/dep.patch") writeFileSync(entry, 'import "../../../external.patch"')
    expect(() => stageProject(entry, temp.path)).toThrow()
  }
  using temp = scratch()
  const { entry, root } = project(temp.path)
  writeFileSync(join(root, "patches/dep.patch"), "patch")
  writeFileSync(
    join(root, "bun.lock"),
    JSON.stringify({
      workspaces: { "": {} },
      packages: { dep: ["dep@1.0.0", "https://example.invalid/dep.tgz", {}, "sha512-fake"] },
    }),
  )
  expect(() => stageProject(entry, temp.path)).toThrow()
})

test("registry installation preserves Lapel integrity without staging a local workspace", () => {
  using temp = scratch()
  const root = join(temp.path, "app")
  mkdirSync(root)
  const entry = join(root, "extension.ts")
  const app = { name: "app", dependencies: { "@lapeljs/core": "0.3.0" } }
  const lock = {
    lockfileVersion: 2,
    workspaces: { "": app },
    packages: {
      "@lapeljs/core": [
        "@lapeljs/core@0.3.0",
        "",
        {},
        `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
      ],
    },
  }
  writeFileSync(join(root, "package.json"), JSON.stringify(app))
  writeFileSync(join(root, "bun.lock"), JSON.stringify(lock, null, 2))
  writeFileSync(entry, "")
  const { build, input } = stageProject(entry, temp.path)
  expect(readFileSync(join(input, "bun.lock"), "utf8")).toBe(JSON.stringify(lock, null, 2))
  expect(JSON.parse(readFileSync(join(build, "bun.lock"), "utf8"))).toEqual(lock)
  expect(JSON.parse(readFileSync(join(build, "package.json"), "utf8"))).toEqual(app)
  for (const dir of [build, input])
    expect(existsSync(join(dir, "node_modules/.lapel-core"))).toBeFalse()
})

test("a local Lapel package is staged only into the offline job and retains catalogs and the original lock", () => {
  using temp = scratch()
  const root = join(temp.path, "app")
  mkdirSync(root)
  const entry = join(root, "extension.ts")
  const app = { name: "app", dependencies: { "@lapeljs/core": "file:../private/lapel.tgz" } }
  const lock = {
    workspaces: { "": app },
    packages: { "@lapeljs/core": ["@lapeljs/core@../private/lapel.tgz", {}, "sha512-example"] },
  }
  const catalogs = { catalog: { effect: "4.2.2" }, catalogs: { tools: { typescript: "7.1.2" } } }
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ ...app, workspaces: { packages: ["apps/*"], ...catalogs } }),
  )
  writeFileSync(join(root, "bun.lock"), JSON.stringify(lock))
  writeFileSync(entry, "")
  const { build, input } = stageProject(entry, temp.path)
  expect(readFileSync(join(input, "bun.lock"), "utf8")).toBe(JSON.stringify(lock))
  expect(readFileSync(join(build, "bun.lock"), "utf8")).not.toContain("private")
  expect(JSON.parse(readFileSync(join(build, "package.json"), "utf8")).workspaces).toEqual({
    packages: ["node_modules/.lapel-core"],
    ...catalogs,
  })
  expect(readdirSync(join(build, "node_modules/.lapel-core"))).toEqual(["package.json"])
  // A consumer's lock never lists what Lapel itself is developed with.
  const preview = JSON.parse(
    readFileSync(join(build, "node_modules/.lapel-core/package.json"), "utf8"),
  )
  expect(preview).not.toHaveProperty("devDependencies")
  expect(JSON.parse(readFileSync(join(build, "bun.lock"), "utf8")).workspaces).toMatchObject({
    "node_modules/.lapel-core": preview,
  })
  expect(existsSync(join(input, "node_modules/.lapel-core/src/cli/lapel.ts"))).toBeTrue()
})

test("a restrictive umask keeps the host scratch private and guest files readable", () => {
  using temp = scratch()
  const { entry, root } = project(temp.path)
  writeFileSync(join(root, "patches/dep.patch"), "patch")
  const zip = join(temp.path, "old.zip")
  const bytes = Buffer.alloc(32)
  writeFileSync(zip, bytes)
  const script = join(import.meta.dir, "../../src/cli/offline/inputs.ts")
  const result = Bun.spawnSync([
    process.execPath,
    "-e",
    `
    import {stageProject,stagePrevious} from ${JSON.stringify(script)}
    process.umask(0o077)
    stageProject(${JSON.stringify(entry)},${JSON.stringify(temp.path)})
    stagePrevious(${JSON.stringify(temp.path)},[{installation:{previous:{sha256:"${digest(bytes)}"}}}],${JSON.stringify(zip)})
  `,
  ])
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(statSync(temp.path).mode & 0o777).toBe(0o700)
  for (const folder of ["input", "input/apps", "input/apps/extension", "previous"])
    expect(statSync(join(temp.path, folder)).mode & 0o777).toBe(0o755)
  for (const file of ["input/apps/extension/extension.ts", `previous/${digest(bytes)}.zip`])
    expect(statSync(join(temp.path, file)).mode & 0o777).toBe(0o644)
})

test("only selected pinned ZIPs are copied, and mismatched and linked archives fail closed", () => {
  using temp = scratch()
  const bytes = Buffer.alloc(32, 1)
  const pin = digest(bytes)
  const test = {
    id: "upgrade",
    layer: "browser",
    file: "case.ts",
    installation: { network: "offline" as const, origins: [], previous: { sha256: pin } },
  }
  const archives = join(temp.path, "archives")
  mkdirSync(archives)
  const path = join(archives, `${pin}.zip`)
  writeFileSync(path, bytes)
  const link = join(archives, "link.zip")
  symlinkSync(path, link)
  const wrong = join(archives, "wrong.zip")
  writeFileSync(wrong, Buffer.alloc(32))
  expect(stagePrevious(temp.path, [], archives)).toBeUndefined()
  expect(() => stagePrevious(temp.path, [test], wrong)).toThrow("pinned previous extension")
  expect(() => stagePrevious(temp.path, [test], link)).toThrow("pinned previous extension")
  const output = stagePrevious(temp.path, [test, test], archives)
  expect(output).toBeTruthy()
  expect(readdirSync(output ?? "")).toEqual([`${pin}.zip`])
})

test("artifacts cannot overwrite references, existing files or the verified source inventory", async () => {
  const { checkDestination } = await import("../../src/cli/offline.ts")
  using temp = scratch()
  const { entry, root } = project(temp.path)
  const references = join(temp.path, "references")
  mkdirSync(references)
  const alias = join(temp.path, "alias")
  symlinkSync(references, alias)
  expect(() => checkDestination(entry, alias)).toThrow()
  expect(() => checkDestination(entry, join(alias, "nested", "shots"))).toThrow()
  const dangling = join(temp.path, "dangling")
  symlinkSync(join(temp.path, "missing"), dangling)
  expect(() => checkDestination(entry, join(dangling, "shots"))).toThrow()
  expect(() => checkDestination(entry, references, references)).toThrow()
  expect(() => checkDestination(entry, join(references, "nested"), references)).toThrow()
  expect(() => checkDestination(entry, join(root, "apps/extension/shots"))).toThrow()
  expect(() => checkDestination(entry, join(root, "packages"))).toThrow()
  expect(() =>
    checkDestination(entry, join(root, "apps/extension/test-results/shots"), references),
  ).not.toThrow()
  expect(checkDestination(entry, join(temp.path, "shots"), references)).toBe(
    join(temp.path, "shots"),
  )
})

test("only explicit failure capture with an artifact directory authorizes failure PNGs", async () => {
  const { offlineVisuals } = await import("../../src/cli/offline.ts")
  const visual = {
    id: "failed-control",
    persisted: true,
    width: 2,
    height: 2,
    bytes: 92,
    sha256: "a".repeat(64),
  }
  const receipts: TestReceipt[] = [
    {
      id: "Panel",
      layer: "browser",
      revision: "b".repeat(64),
      attempted: 1,
      passed: 0,
      failed: 1,
      failedCases: [1],
      stale: false,
      failures: [
        {
          case: 1,
          file: "case.ts",
          category: "hidden",
          rerun: "bun lapel test --target chrome --id Panel --layer browser --offline --json",
          visual,
        },
      ],
    },
  ]
  expect(() => offlineVisuals(receipts, { artifacts: "output" })).toThrow()
  expect(() => offlineVisuals(receipts, { captureFailures: true })).toThrow()
  expect(offlineVisuals(receipts, { artifacts: "output", captureFailures: true })).toEqual([visual])
})

test.each(["remote", "copy", "cancel", "protocol", "lost", "unowned"])(
  "Docker %s failure cleans up only this job",
  (mode) => {
    using temp = scratch()
    const { entry, root } = project(temp.path)
    writeFileSync(join(root, "patches/dep.patch"), "patch")
    const log = join(temp.path, "operations")
    const id = "a".repeat(64)
    writeFileSync(
      join(temp.path, "docker"),
      `#!/bin/sh
echo "$*" >> "${log}"
if [ -n "$LAPEL_SECRET" ]; then exit 1; fi
echo "PRIVATE_DOCKER_DIAGNOSTIC" >&2
case " $* " in
  *" context inspect "*) echo "${mode === "remote" ? "ssh://remote" : "unix:///tmp/local.sock"}" ;;
  *" image ls "*) exit 0 ;;
  *" build "*) echo "sha256:${id}" ;;
  *" create "*)
    if [ "${mode}" = lost ] || [ "${mode}" = unowned ]; then
      while [ "$1" != --name ]; do shift; done
      owner=\${4#lapel.offline=}
      echo "${id} $2 ${mode === "unowned" ? "foreign" : "$owner"}" > "${log}.inspect"
      exit 1
    fi
    echo "${id}" ;;
  *" container ls "*) read -r match < "${log}.inspect"; echo "$match" ;;
  *" cp "*) ${mode === "cancel" ? "exec /bin/sleep 5" : mode === "copy" ? "exit 1" : "exit 0"} ;;
  *" start "*) echo "malformed reply" ;;
  *" rm "*) exit 0 ;;
  *) exit 2 ;;
esac`,
      { mode: 0o700 },
    )
    const cli = join(import.meta.dir, "../../src/cli/offline.ts")
    // Deliberately no real Docker binary on PATH. Exercise the same subprocess
    // and adapter boundary, without issuing an actual verification job.
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      import {runOffline} from ${JSON.stringify(cli)}
      import {existsSync, readFileSync} from "node:fs"
      const controller = new AbortController()
      const log = ${JSON.stringify(log)}
      const timer = setInterval(() => {
        if (${mode === "cancel"} && existsSync(log) && readFileSync(log, "utf8").includes(" cp ")) controller.abort()
      }, 10)
      try {
        await runOffline(${JSON.stringify(entry)},${JSON.stringify({
          ...(mode === "copy" || mode === "protocol" ? { artifacts: join(temp.path, "out") } : {}),
          captureFailures: mode !== "copy",
        })},{},{target:"chrome",tests:[]},{affected:{tests:[]}},"invalid",controller.signal)
        process.exitCode=1
      } catch(error) { console.log(JSON.stringify(error.fields)) }
      finally { clearInterval(timer) }
    `,
      ],
      { env: { PATH: temp.path, LAPEL_SECRET: "secret" } },
    )
    expect(proc.exitCode, proc.stderr.toString()).toBe(0)
    expect(proc.stderr.toString()).toBe("")
    const report = proc.stdout.toString()
    expect(report).not.toContain("PRIVATE_DOCKER_DIAGNOSTIC")
    expect(report).not.toContain(temp.path)
    const commands = readFileSync(log, "utf8").trim()
    if (mode === "remote") {
      expect(JSON.parse(report).code).toBe("VerifyRunnerUnavailable")
      expect(commands).not.toContain("build")
    } else {
      expect(JSON.parse(report).code).toBe(
        mode === "protocol" ? "VerifyRunnerProtocol" : "VerifyOffline",
      )
      expect(commands).toContain("--network none")
      expect(commands).toContain("--cap-drop ALL --security-opt no-new-privileges")
      expect(commands).not.toContain("--mount")
      expect(commands.includes("LAPEL_CAPTURE_FAILURES=1")).toBe(mode === "protocol")
      if (mode === "lost" || mode === "unowned") {
        expect(commands.match(/ create /g)).toHaveLength(1)
        expect(commands).toContain("container ls --all --no-trunc --filter name=^/lapel-offline-")
      }
      if (mode === "unowned") {
        expect(commands).not.toContain("rm --force")
        expect(JSON.parse(report).field).toBe("cleanup")
      } else {
        const after = commands.split(`rm --force ${id}`)
        expect(after).toHaveLength(2)
        // Only the project image's own cleanup follows the container's removal.
        expect(after[1]).not.toMatch(/ (create|start|build|cp) /)
      }
      expect(commands.includes("start --attach")).toBe(mode === "protocol")
      if (mode === "protocol") {
        expect(JSON.parse(report).next).toContain("--offline")
        expect(report).not.toContain("--runner")
        expect(JSON.parse(report)).toMatchObject({ phase: "verify", target: "chrome" })
      }
    }
  },
)

const identity = {
  kind: "project",
  target: "chrome",
  inputs: "1".repeat(64),
  version: "161.0.1.2",
} satisfies ImageIdentity

const base: FakeImage = {
  id: fakeId("a"),
  tags: ["lapel-browsers:chrome-base"],
  labels: {},
  size: 1,
}

// A project layer built by the fake engine, held the way one offline run holds it.
function layer(path: string) {
  const context = join(path, "context")
  mkdirSync(context, { recursive: true })
  writeFileSync(join(context, "bun.lock"), "{}")
  const file = join(path, "Dockerfile.run")
  writeFileSync(file, "FROM base")
  const docker = fakeDocker(path, { images: [structuredClone(base)] })
  const left: string[] = []
  return {
    docker,
    left,
    spec: { file, context },
    run: (signal?: AbortSignal) =>
      runImage([join(path, "docker")], identity, { file, context }, signal, () =>
        left.push("left"),
      ),
    images: () =>
      docker
        .state()
        .images.map(({ id, tags }) => ({ id, tags }))
        .filter(({ id }) => id !== base.id),
  }
}

test("a run's image is removed by ID, also when the run fails, and a second run adds nothing", async () => {
  using temp = scratch()
  const { docker, left, run, images } = layer(temp.path)
  const ids: string[] = []
  for (const fails of [false, true]) {
    const attempt = async () => {
      await using image = await run()
      ids.push(image.id)
      expect(images()).toEqual([{ id: image.id, tags: [expect.stringMatching(/^lapel-project:/)] }])
      if (fails) throw new Error("the job failed")
    }
    if (fails) await expect(attempt()).rejects.toThrow("the job failed")
    else await attempt()
    expect(images()).toEqual([])
  }
  expect(ids[0]).toBe(ids[1])
  expect(left).toEqual([])
  expect(docker.state().images).toEqual([base])
  expect(docker.log().filter((line) => line.startsWith("image rm"))).toEqual([
    `image rm --no-prune ${ids[0]}`,
    `image rm --no-prune ${ids[0]}`,
  ])
})

test("an interrupted build leaves no image behind", async () => {
  using temp = scratch()
  const { docker, run, images } = layer(temp.path)
  // The engine finishes the image, then the client is stopped before it hears the ID.
  docker.update((state) => state.hooks.push({ on: "build --builder", hang: true }))
  const controller = new AbortController()
  const timer = setInterval(() => {
    if (images().length) controller.abort()
  }, 20)
  try {
    await expect(run(controller.signal)).rejects.toThrow()
  } finally {
    clearInterval(timer)
  }
  expect(images()).toEqual([])
})

test("an image that is shared, older than the run or in use is left for prune", async () => {
  using temp = scratch()
  const { docker, left, run, images } = layer(temp.path)
  let id = ""
  {
    await using image = await run()
    id = image.id
  }
  // Another run resolved to the same ID while this one held it.
  docker.update((state) =>
    state.hooks.push({
      on: "image ls --no-trunc --quiet --filter reference=lapel-project:",
      tag: [id, "lapel-project:other-run"],
    }),
  )
  {
    await using image = await run()
    expect(image.id).toBe(id)
  }
  expect(images()).toEqual([{ id, tags: ["lapel-project:other-run"] }])
  // It now exists before the next run, which gives back only its own name.
  {
    await using image = await run()
    expect(image.id).toBe(id)
    expect(images()[0]?.tags).toHaveLength(2)
  }
  expect(images()).toEqual([{ id, tags: ["lapel-project:other-run"] }])
  docker.update((state) => {
    state.images = [structuredClone(base)]
  })
  {
    await using image = await run()
    docker.update((state) =>
      state.containers.push({ id: "c".repeat(64), image: image.id, labels: {} }),
    )
  }
  expect(images()).toEqual([{ id, tags: [expect.stringMatching(/^lapel-project:/)] }])
  expect(left).toEqual([])
})

test("an image the run did not create is never removed, even under its only name", async () => {
  using temp = scratch()
  const { docker, run, images } = layer(temp.path)
  let id = ""
  {
    await using image = await run()
    id = image.id
  }
  docker.update((state) => {
    state.images.push({
      id,
      tags: [],
      labels: { "lapel.browsers": "project" },
      size: 1,
    })
  })
  {
    await using image = await run()
    expect(image.id).toBe(id)
  }
  expect(images()).toHaveLength(1)
})

test("a failed cleanup is reported without hiding the run's result", async () => {
  using temp = scratch()
  const { docker, left, run, images } = layer(temp.path)
  docker.update((state) => state.hooks.push({ on: "image rm", fail: true }))
  async function job() {
    await using image = await run()
    return `ran ${image.id}`
  }
  await expect(job()).resolves.toStartWith("ran sha256:")
  expect(left).toEqual(["left"])
  expect(images()).toHaveLength(1)
})

test("a signal to a repository script still removes its image before it exits", async () => {
  using temp = scratch()
  const { docker, spec, images } = layer(temp.path)
  const source = join(import.meta.dir, "../../src/cli/offline/images.ts")
  const script = `
    import {interruptible, runImage} from ${JSON.stringify(source)}
    await interruptible(async (signal) => {
      await using image = await runImage(
        [${JSON.stringify(join(temp.path, "docker"))}],
        ${JSON.stringify({ ...identity, kind: "harness" })},
        ${JSON.stringify(spec)},
        signal,
      )
      console.log("built")
      // Stands in for a running container: a signal listener alone does not keep Bun alive.
      const alive = setInterval(() => {}, 1000)
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error()), {once: true}))
        .finally(() => clearInterval(alive))
    })
  `
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "ignore" })
  for await (const chunk of child.stdout) {
    if (new TextDecoder().decode(chunk).includes("built")) break
  }
  expect(images()).toHaveLength(1)
  child.kill("SIGINT")
  await child.exited
  expect(child.signalCode).toBe("SIGINT")
  expect(images()).toEqual([])
  expect(docker.log().at(-1)).toStartWith("image rm --no-prune sha256:")
})

test.each(["chrome", "firefox"] as const)(
  "an offline %s job stays isolated and leaves only the environment behind",
  (target) => {
    using temp = scratch()
    const { entry, root } = project(temp.path)
    writeFileSync(join(root, "patches/dep.patch"), "patch")
    const docker = fakeDocker(temp.path)
    const cli = join(import.meta.dir, "../../src/cli/offline.ts")
    const script = `
      import {runOffline} from ${JSON.stringify(cli)}
      try {
        await runOffline(${JSON.stringify(entry)},{},{},{target:${JSON.stringify(target)},tests:[]},{affected:{tests:[]}},"invalid")
      } catch (error) { console.log(JSON.stringify(error.fields)) }
    `
    const images: string[][] = []
    for (let run = 0; run < 2; run++) {
      const result = Bun.spawnSync([process.execPath, "-e", script], {
        env: { PATH: temp.path },
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      // The fake container answers nonsense, so the job itself fails.
      expect(JSON.parse(result.stdout.toString())).toMatchObject({
        code: "VerifyRunnerProtocol",
        target,
      })
      images.push(docker.state().images.map((image) => image.id))
    }
    expect(images[1]).toEqual(images[0] ?? [])
    expect(docker.state().images.map((image) => image.tags)).toEqual([
      [expect.stringMatching(new RegExp(`^lapel-browsers:${target}-[a-f0-9]{64}$`))],
    ])
    expect(docker.state().containers).toEqual([])
    const creates = docker.log().filter((line) => line.startsWith("create "))
    expect(creates).toHaveLength(2)
    for (const line of creates) {
      expect(line).toContain("--network none --cap-drop ALL --security-opt no-new-privileges")
      expect(line).toContain(" timeout --kill-after=3s 165s ")
      expect(line.includes("LAPEL_FIREFOX_NATIVE=1")).toBe(target === "firefox")
    }
    expect(docker.log().filter((line) => line.startsWith("build "))).toHaveLength(3)
  },
)

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} during an offline job removes its container and project image`, async () => {
    using temp = scratch()
    const docker = fakeDocker(temp.path, { hooks: [{ on: "start --attach", hang: true }] })
    const root = resolve(import.meta.dir, "../../../..")
    const cli = join(root, "node_modules/.bin/lapel")
    const run = Bun.spawn([process.execPath, cli, "verify", "--offline", "--clean", "--json"], {
      cwd: join(root, "examples/markdown-it"),
      env: { ...process.env, PATH: `${temp.path}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    })
    while (!docker.log().some((line) => line.startsWith("start "))) {
      expect(run.exitCode).toBeNull()
      await Bun.sleep(50)
    }
    run.kill(signal)
    await run.exited
    expect(docker.state().containers).toEqual([])
    expect(docker.state().images.map((image) => image.tags)).toEqual([
      [expect.stringMatching(/^lapel-browsers:chrome-[a-f0-9]{64}$/)],
    ])
  }, 120_000)
}
