import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import framework from "../../package.json" with { type: "json" }
import { environmentDigest } from "../../src/cli/offline/environment.ts"
import { fakeDocker, fakeId } from "./fake-docker.ts"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

function run(cwd: string, args: string[], status = 0) {
  const result = Bun.spawnSync([process.execPath, cli, "doctor", ...args], {
    cwd,
    env: {
      ...process.env,
      PATH: cwd,
      LAPEL_FIREFOX_EXECUTABLE_PATH: join(cwd, "PRIVATE-firefox"),
      PLAYWRIGHT_BROWSERS_PATH: join(cwd, "PRIVATE-browsers"),
    },
  })
  const output = result.stdout.toString().trim()
  expect(result.exitCode, output + result.stderr.toString()).toBe(status)
  expect(result.stderr.toString()).toBe("")
  expect(output).not.toContain(cwd)
  expect(output).not.toContain("PRIVATE")
  expect(existsSync(join(cwd, "executed"))).toBe(false)
  return output
}

function doctor(cwd: string, args: string[], status = 0) {
  const output = run(cwd, [...args, "--json"], status)
  expect(output.split("\n")).toHaveLength(1)
  const result = JSON.parse(output)
  expect(result).toMatchObject({ schemaVersion: 1, command: "doctor", ok: status === 0 })
  return result
}

function project(cwd: string) {
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"), "dir")
  writeFileSync(join(cwd, "extension.ts"), 'await Bun.write("executed", "PRIVATE")')
  writeFileSync(join(cwd, "lapel.tests.ts"), 'await Bun.write("executed", "PRIVATE")')
}

test("doctor finds workspace dependencies relative to the entry and only inspects tools", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-doctor-"))
  const cwd = temp.path
  project(cwd)
  const nested = join(cwd, "nested")
  mkdirSync(nested)
  writeFileSync(join(nested, "app.ts"), 'await Bun.write("executed", "PRIVATE")')
  writeFileSync(
    join(nested, "tsconfig.json"),
    `{
    // TypeScript accepts JSON with comments
    "compilerOptions": { "strict": true, "exactOptionalPropertyTypes": true, },
  }`,
  )
  for (const tool of ["docker", "PRIVATE-firefox"]) {
    writeFileSync(join(cwd, tool), "#!/bin/sh\necho PRIVATE > executed\n", { mode: 0o755 })
  }
  writeFileSync(join(cwd, "bun.lock"), "{}")
  const chrome = doctor(cwd, ["nested/app.ts"])
  expect(chrome).toMatchObject({
    target: "chrome",
    mode: "static",
    checks: {
      bun: { version: Bun.version, required: true },
      lapel: { version: framework.version },
      effect: { version: framework.devDependencies.effect },
      browser: {
        status: "missing",
        required: false,
        next: expect.stringContaining(framework.dependencies.playwright),
      },
      docker: { status: "present" },
    },
    capabilities: { plan: true, typecheck: true, local: false, native: false, offline: true },
  })
  expect(doctor(cwd, ["--target", "firefox"])).toMatchObject({
    target: "firefox",
    checks: {
      tsconfig: { status: "missing", required: false },
      browser: { status: "present" },
      native: { status: "missing", next: expect.stringContaining("LAPEL_FIREFOX_NATIVE") },
    },
    capabilities: { typecheck: false, local: true, native: false, offline: true },
  })
  expect(doctor(cwd, ["--target", "safari"])).toMatchObject({
    target: "safari",
    checks: { native: { status: "unsupported" } },
    capabilities: { native: false, offline: false },
  })
  expect(existsSync(join(cwd, ".lapel"))).toBe(false)
})

test("doctor does not count globally cached packages or echo arbitrary project metadata", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-doctor-"))
  const cwd = temp.path
  mkdirSync(join(cwd, ".git"))
  const missing = doctor(cwd, ["PRIVATE-entry.ts"], 1)
  expect(missing).toMatchObject({
    checks: {
      entry: { status: "missing", required: true },
      effect: { status: "missing", required: true },
      lapel: { status: "missing", required: true },
      typescript: { status: "missing", required: false },
      docker: { status: "missing", required: false },
    },
    capabilities: { plan: false, offline: false },
  })
  const effect = join(cwd, "node_modules/effect")
  mkdirSync(effect, { recursive: true })
  writeFileSync(join(cwd, "tsconfig.json"), '{"compilerOptions":{"strict":false}}')
  for (const version of ["3.0.0", "PRIVATE-path"]) {
    writeFileSync(join(effect, "package.json"), JSON.stringify({ name: "effect", version }))
    expect(doctor(cwd, [], 1).checks).toMatchObject({
      effect: {
        status: "incompatible",
        next: expect.stringContaining(framework.peerDependencies.effect),
      },
      typescript: { status: "missing", required: true },
      tsconfig: { status: "incompatible", required: true },
    })
  }
  writeFileSync(
    join(effect, "package.json"),
    JSON.stringify({
      name: "effect",
      version: `${framework.devDependencies.effect}+PRIVATE`,
    }),
  )
  expect(doctor(cwd, [], 1).checks.effect).toMatchObject({
    status: "present",
    version: framework.devDependencies.effect,
  })
  expect(run(cwd, [], 1)).toContain("action required")
  expect(doctor(cwd, ["--target", "PRIVATE"], 1)).toMatchObject({ code: "LAPEL_ARGUMENTS" })
})

test("doctor distinguishes skipped, inherited and invalid compiler settings", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-doctor-"))
  const cwd = temp.path
  project(cwd)
  const summary = run(cwd, ["--target", "firefox"])
  expect(summary).toContain("Firefox prerequisites")
  expect(summary).toContain("verify skips typechecking")
  expect(summary).toContain("LAPEL_FIREFOX_EXECUTABLE_PATH")
  const config = join(cwd, "tsconfig.json")
  writeFileSync(config, '{"extends":"./PRIVATE.json"}')
  expect(doctor(cwd, [])).toMatchObject({
    checks: { tsconfig: { status: "unverified", next: expect.stringContaining("--showConfig") } },
    capabilities: { typecheck: false },
  })
  writeFileSync(config, '{"compilerOptions":{"strict":true,"exactOptionalPropertyTypes":false}}')
  expect(doctor(cwd, [], 1)).toMatchObject({
    checks: { tsconfig: { status: "incompatible" } },
    capabilities: { plan: true, typecheck: false, local: false },
  })
  // Bun parses the caller's tsconfig before the CLI starts. Check a malformed
  // project from outside it so we can assert both streams are free of its data.
  const nested = join(cwd, "nested")
  mkdirSync(nested)
  writeFileSync(join(nested, "app.ts"), "throw new Error('PRIVATE')")
  writeFileSync(join(nested, "tsconfig.json"), "{PRIVATE")
  expect(doctor(cwd, ["nested/app.ts"], 1).checks.tsconfig).toMatchObject({
    status: "incompatible",
    next: expect.stringContaining("JSON syntax"),
  })
})

test("doctor reports the engine and each environment with the command that builds it", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-doctor-"))
  const cwd = temp.path
  project(cwd)
  const chrome = `lapel-browsers:chrome-${environmentDigest("chrome")}`
  const docker = fakeDocker(cwd, {
    images: [{ id: fakeId("a"), tags: [chrome], labels: {}, size: 1 }],
  })
  expect(doctor(cwd, []).checks).toMatchObject({
    engine: { status: "present", required: false },
    chromeEnvironment: { status: "present" },
    firefoxEnvironment: {
      status: "missing",
      required: false,
      next: expect.stringContaining("bun lapel browsers install --target firefox"),
    },
  })
  // Diagnosis only asks. It never builds, starts or removes anything.
  for (const line of docker.log()) expect(line).toMatch(/^(context inspect|image ls) /)

  fakeDocker(cwd, { hooks: [{ on: "context inspect", fail: true }] })
  expect(doctor(cwd, []).checks).toMatchObject({
    engine: { status: "missing", next: expect.stringContaining("Start Docker") },
    chromeEnvironment: { status: "unverified" },
    firefoxEnvironment: { status: "unverified" },
  })
})
