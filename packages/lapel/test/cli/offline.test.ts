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
import { join } from "node:path"
import { stagePrevious, stageProject } from "../../src/cli/offline/inputs.ts"
import { digest } from "../../src/cli/revision.ts"
import type { TestReceipt } from "../../src/cli/tests.ts"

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
      } else expect(commands).toEndWith(`rm --force ${id}`)
      expect(commands.includes("start --attach")).toBe(mode === "protocol")
      if (mode === "protocol") {
        expect(JSON.parse(report).next).toContain("--offline")
        expect(report).not.toContain("--runner")
        expect(JSON.parse(report)).toMatchObject({ phase: "verify", target: "chrome" })
      }
    }
  },
)
