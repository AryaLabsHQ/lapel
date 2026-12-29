import assert from "node:assert/strict"
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import framework from "../../../package.json" with { type: "json" }
import { resolveThroughParent } from "../../build/paths.ts"
import { Diagnostic, type TestRef } from "../protocol.ts"
import { digest, snapshot } from "../revision.ts"

function read(file: string) {
  assert(lstatSync(file).isFile() && realpathSync(file) === file)
  return readFileSync(file)
}

function write(dir: string, name: string, bytes: string | Buffer) {
  const file = join(dir, name)
  // docker cp preserves permissions and copies as root. The enclosing host
  // scratch directory stays private, the container runs as the bun user.
  assert(file.startsWith(dir + sep))
  const created = mkdirSync(dirname(file), { recursive: true })
  if (created) {
    for (
      let folder = dirname(file);
      folder === dir || folder.startsWith(dir + sep);
      folder = dirname(folder)
    ) {
      chmodSync(folder, 0o755)
      if (folder === created) break
    }
  }
  writeFileSync(file, bytes, { flag: "wx" })
  chmodSync(file, 0o644)
}

function rootFor(dir: string) {
  while (!lstatSync(join(dir, "bun.lock"), { throwIfNoEntry: false })) {
    assert(dirname(dir) !== dir && !lstatSync(join(dir, ".git"), { throwIfNoEntry: false }))
    dir = dirname(dir)
  }
  return dir
}

function safe(name: string) {
  return name.split(sep).every((part) => part && !part.startsWith(".") && part !== "node_modules")
}

function record(value: unknown): asserts value is Record<string, unknown> {
  assert(value && typeof value === "object" && !Array.isArray(value))
}

// Preview code must resolve inside node_modules. Otherwise standalone source
// discovery counts the installed Lapel as project code on the worker alone.
const previewDir = "node_modules/.lapel-core"

const dependencyKeys = [
  "name",
  "version",
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "overrides",
  "resolutions",
  "catalog",
  "catalogs",
  "patchedDependencies",
  "trustedDependencies",
  "workspaces",
]

// A packed release candidate or a file dependency from create-lapel can live
// outside the checkout. Install its dependencies using the executing package's
// metadata, then transfer the actual implementation with networking disabled.
// The coordinator and worker still compare every file in Lapel and the original lock.
function installInputs(
  build: Map<string, string | Buffer>,
  project: string,
  stage: Set<string>,
  dependency: (name: string) => Buffer,
) {
  const lock: unknown = Bun.JSONC.parse(dependency("bun.lock").toString())
  record(lock)
  const { workspaces, packages } = lock
  record(workspaces)
  record(packages)
  assert(Object.hasOwn(workspaces, ""))
  let preview = false
  for (const [name, pkg] of Object.entries(packages)) {
    assert(Array.isArray(pkg) && typeof pkg[0] === "string")
    if (pkg[0].includes("@workspace:")) continue
    if (name === framework.name && /^@lapeljs\/core@(?:file:|\.?\.?\/|[^:]+\.tgz$)/.test(pkg[0])) {
      preview = true
      packages[name] = [`${framework.name}@workspace:${previewDir}`]
    } else {
      assert(pkg[1] === "" && /^sha512-[A-Za-z0-9+/]+=*$/.test(pkg[3]))
    }
  }
  const members = Object.keys(workspaces)
  for (const dir of members) {
    assert(!dir || safe(dir))
    const name = join(dir, "package.json")
    stage.add(name)
    const pkg: unknown = JSON.parse(dependency(name).toString())
    record(pkg)
    const manifest = Object.fromEntries(
      dependencyKeys.filter((k) => Object.hasOwn(pkg, k)).map((k) => [k, pkg[k]]),
    )
    const member: unknown = workspaces[dir]
    record(member)
    if (member.name === framework.name) {
      assert(dir && !preview)
      stageCore(dir)
    }
    if (preview) {
      if (!dir) {
        const packages = [...members.filter(Boolean), previewDir]
        const config = manifest.workspaces
        if (!config || Array.isArray(config)) manifest.workspaces = packages
        else {
          record(config)
          config.packages = packages
        }
      }
      for (const key of ["dependencies", "devDependencies"]) {
        const deps = manifest[key]
        if (!deps) continue
        record(deps)
        if (!Object.hasOwn(deps, framework.name)) continue
        const locked: unknown = member[key]
        record(locked)
        assert(locked[framework.name] === deps[framework.name])
        locked[framework.name] = "workspace:*"
        deps[framework.name] = "workspace:*"
      }
    }
    if (!dir && manifest.patchedDependencies) {
      record(manifest.patchedDependencies)
      for (const file of Object.values(manifest.patchedDependencies)) {
        assert(typeof file === "string" && safe(file) && file.endsWith(".patch"))
        build.set(file, dependency(file))
      }
    }
    const encoded = JSON.stringify(manifest)
    assert(!encoded.includes("://"))
    build.set(name, encoded)
  }
  if (preview) {
    // The consumer's lock covers what the package needs, never what Lapel is developed with.
    const { name, version, dependencies, peerDependencies, bin } = framework
    workspaces[previewDir] = { name, version, dependencies, peerDependencies, bin }
    build.set(join(previewDir, "package.json"), JSON.stringify(workspaces[previewDir]))
    stageCore(previewDir)
  }
  const install = JSON.stringify(lock)
  assert(!install.includes("://"))
  build.set("bun.lock", install)
  return members.includes(project) ? project : ""

  function stageCore(dest: string) {
    stage.add(join(dest, "package.json"))
    const core = resolve(import.meta.dir, "../../..")
    for (const name of new Bun.Glob("src/**/*").scanSync({ cwd: core, onlyFiles: true }))
      stage.add(join(dest, name))
  }
}

// Use the exact bytes read for staging to key visual selection. Re-enumerate the
// inputs when checking freshness so added and removed configs also invalidate it.
function inventory(entry: string) {
  const dir = realpathSync(dirname(entry))
  const root = rootFor(dir)
  const project = relative(root, dir)
  const image = new Map<string, string | Buffer>()
  const stage = new Set(["bun.lock"])
  const dependencies = new Map<string, Buffer>()
  function dependency(name: string) {
    const bytes = dependencies.get(name) ?? read(join(root, name))
    dependencies.set(name, bytes)
    return bytes
  }
  const filter = installInputs(image, project, stage, dependency)
  for (const name of readdirSync(root)) {
    if (!name.startsWith("tsconfig") || !name.endsWith(".json")) continue
    dependency(name)
    stage.add(name)
  }
  const files = [...dependencies.keys()].sort().map((name) => [name, digest(dependency(name))])
  const key = digest(JSON.stringify([project, files]))
  return { key, dir, root, project, filter, stage, image, dependencies }
}

export function offlineDependencyDigest(entry: string) {
  try {
    return inventory(entry).key
  } catch {
    // A cache miss is safe. Actual execution diagnoses unsupported inputs.
    return undefined
  }
}

function changed() {
  return new Diagnostic({
    code: "VerifyStale",
    phase: "inputs",
    message: "The offline project's dependency inputs changed.",
    next: "Check the lockfile, workspace manifests, root TypeScript configs and declared patches, then repeat on a stable checkout.",
  })
}

export function stageProject(entry: string, scratch: string, expectedDigest?: string) {
  const { key, dir, root, project, filter, stage, image, dependencies } = inventory(entry)
  if (expectedDigest !== undefined && key !== expectedDigest) throw changed()
  const build = join(scratch, "build")
  const input = join(scratch, "input")
  for (const [name, bytes] of image) write(build, name, bytes)
  for (const name of Object.keys(snapshot(entry).files)) {
    const path = relative(root, resolve(dir, name))
    assert(safe(path))
    stage.add(path)
  }
  for (const name of stage) {
    const file = name.startsWith(`${previewDir}/`)
      ? resolve(import.meta.dir, "../../..", relative(previewDir, name))
      : join(root, name)
    write(input, name, dependencies.get(name) ?? read(file))
  }
  function checkInputs() {
    if (offlineDependencyDigest(entry) !== key) throw changed()
  }
  return { build, input, project, filter, checkInputs }
}

export function stagePrevious(scratch: string, tests: readonly TestRef[], previousZip?: string) {
  if (!previousZip) return
  const pins = new Set(tests.flatMap((test) => test.installation?.previous?.sha256 ?? []))
  if (!pins.size) return
  try {
    const input = resolveThroughParent(previousZip)
    const directory = lstatSync(input).isDirectory()
    assert(directory || pins.size === 1)
    const dest = join(scratch, "previous")
    for (const pin of pins) {
      const file = directory ? join(input, `${pin}.zip`) : input
      const stat = lstatSync(file)
      assert(stat.isFile() && stat.size >= 22 && stat.size <= 32 * 1024 * 1024)
      const bytes = read(file)
      assert(digest(bytes) === pin)
      write(dest, `${pin}.zip`, bytes)
    }
    return dest
  } catch {
    throw new Diagnostic({
      code: "LAPEL_PREVIOUS_ZIP",
      phase: "chrome",
      message: "Could not stage the pinned previous extension.",
      next: "Supply --previous-zip with the reviewed regular ZIP file or a directory of <sha256>.zip files for the selected scenarios.",
    })
  }
}
