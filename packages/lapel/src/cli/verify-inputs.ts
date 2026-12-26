import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Schema } from "effect"
import { Diagnostic, DiagnosticFields, TestTargets } from "./protocol.ts"
import { projectReport } from "./report.ts"
import { digest } from "./revision.ts"
import { Revision } from "./trace-protocol.ts"

const Matrix = Schema.Struct({
  revision: Revision,
  declarations: Revision,
  targets: TestTargets,
})

export async function matrix(entry: string) {
  const result = await projectReport("targets", entry)
  if (!result.ok) {
    // This pass only reads declarations. A bad definition is not a Chrome failure.
    const { target: _, ...fields } = Schema.decodeUnknownSync(DiagnosticFields)(result)
    throw new Diagnostic(fields)
  }
  return Schema.decodeUnknownSync(Matrix)(result)
}

function lockfile(entry: string) {
  let dir = realpathSync(dirname(entry))
  while (true) {
    for (const name of [
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ]) {
      const file = join(dir, name)
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (!stat) continue
      if (!stat.isFile()) throw new Error("Expected a regular lockfile")
      return digest(readFileSync(file))
    }
    const parent = dirname(dir)
    if (dir === parent || lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return null
    dir = parent
  }
}

// Source revisions deliberately exclude dependencies. Match the executing
// package itself, including the drivers, even for unpublished workspace builds.
export function toolchain(entry: string) {
  const root = resolve(import.meta.dir, "../..")
  const paths = ["package.json"]
  function visit(dir: string) {
    for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (item.name.startsWith(".")) continue
      const path = join(dir, item.name)
      if (item.isDirectory()) visit(path)
      else if (item.isFile()) paths.push(path)
      else throw new Error("Unexpected file in the Lapel package")
    }
  }
  visit("src")
  const files = paths.sort().map((path) => [path, digest(readFileSync(join(root, path)))])
  return {
    bun: Bun.version,
    lapelSha256: digest(JSON.stringify(files)),
    lockfileSha256: lockfile(entry),
  }
}

export async function runnerInputs(entry: string) {
  return { ...(await matrix(entry)), toolchain: toolchain(entry) }
}

export type RunnerInputs = Awaited<ReturnType<typeof runnerInputs>>
