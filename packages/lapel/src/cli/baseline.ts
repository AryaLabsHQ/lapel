import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import type { Baseline } from "./check.ts"
import { Diagnostic } from "./protocol.ts"
import { digest, generatedDirectory, generatedFile, inventory, snapshot } from "./revision.ts"
import { workspace } from "./workspace.ts"

function invalidBase() {
  return new Diagnostic({
    code: "VerifyBase",
    phase: "plan",
    message: "The Git baseline could not be read from a local commit.",
    next: "Fetch the requested ref, check its name and run verify --changed --base origin/main.",
  })
}

// Resolve the ref once. Only read raw objects by object ID, without checking
// anything out, applying Git filters, invoking a diff driver or importing old code.
export function git(entry: string, args: string[], input?: string) {
  const executable = Bun.which("git")
  if (!executable) throw invalidBase()
  const result = Bun.spawnSync(
    [executable, "--no-optional-locks", "--no-replace-objects", ...args],
    {
      cwd: dirname(entry),
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
      stdin: input === undefined ? "ignore" : Buffer.from(input),
      stderr: "ignore",
      timeout: 30_000,
    },
  )
  if (result.exitCode !== 0) throw invalidBase()
  return result.stdout
}

export const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export function resolveBase(entry: string, ref: string) {
  if (!/^[\w][\w./-]*(?:[~^]\d*)*$/.test(ref) || ref.includes("..")) throw invalidBase()
  const commit = git(entry, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
    .toString()
    .trim()
  if (!oid.test(commit)) throw invalidBase()
  return commit
}

export function validatePath(path: string) {
  if (
    /[\p{Cc}\\:]/u.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Diagnostic({
      code: "VerifyBasePath",
      phase: "plan",
      message:
        "Changed verification requires project-relative paths inside the project or its workspace packages.",
      next: "Move external inputs under the project or a workspace package, or run verify --clean.",
    })
}

export function workspacePaths(entry: string, files: Readonly<Record<string, string>>) {
  const root = realpathSync(dirname(entry))
  const members = workspace(root)
  const siblings = new Set<string>()
  const paths = new Set<string>()
  for (const file of Object.keys(files)) {
    if (members && file.startsWith("../")) {
      const path = resolve(root, file)
      const pkg = members.member(path)
      if (
        relative(root, path).split(sep).join("/") === file &&
        (members.config === path || pkg) &&
        realpathSync(path) === path
      ) {
        validatePath(file.replace(/^(?:\.\.\/)+/, ""))
        siblings.add(file)
        paths.add(pkg ? relative(root, pkg.dir).split(sep).join("/") : file)
        continue
      }
    }
    validatePath(file)
  }
  return { siblings, paths }
}

type Inputs = Pick<Baseline, "files" | "importers">

// The scanner ignores links. A root documentation alias adds no input when
// both trees point directly to the same tracked, non-executable guide.
function guideAlias(
  entry: string,
  source: Inputs,
  path: string,
  id: string,
  guides: ReadonlySet<string>,
) {
  if (!/^[\w-]+\.md$/i.test(path) || Object.hasOwn(source.importers, path)) return false
  const alias = join(dirname(entry), path)
  if (!lstatSync(alias, { throwIfNoEntry: false })?.isSymbolicLink()) return false
  const target = readlinkSync(alias)
  if (!guides.has(target) || Object.hasOwn(source.importers, target)) return false
  const guide = lstatSync(join(dirname(entry), target), { throwIfNoEntry: false })
  return (
    guide?.isFile() &&
    (guide.mode & 0o111) === 0 &&
    git(entry, ["cat-file", "blob", id]).equals(Buffer.from(target))
  )
}

/** Each file's committed bytes, without filters or attributes. */
export function* readBlobs(entry: string, blobs: ReadonlyMap<string, string>) {
  if (!blobs.size) return
  const bytes = git(entry, ["cat-file", "--batch"], `${[...blobs.values()].join("\n")}\n`)
  let offset = 0
  for (const [file, id] of blobs) {
    const line = bytes.indexOf(10, offset)
    if (line < 0) throw invalidBase()
    const [object, type, length] = bytes.toString("ascii", offset, line).split(" ")
    const size = Number(length)
    const end = line + 1 + size
    if (
      object !== id ||
      type !== "blob" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      bytes[end] !== 10
    )
      throw invalidBase()
    yield [file, bytes.subarray(line + 1, end)] as const
    offset = end + 1
  }
  if (offset !== bytes.length) throw invalidBase()
}

export function gitBaseline(entry: string, ref: string, inputs?: Inputs) {
  const commit = resolveBase(entry, ref)
  const source = inputs ?? snapshot(entry)
  const { siblings, paths } = workspacePaths(entry, source.files)
  const tree = git(entry, [
    "--literal-pathspecs",
    "ls-tree",
    "-r",
    "-z",
    commit,
    "--",
    ".",
    ...paths,
  ])
  const blobs = new Map<string, string>()
  const items = new TextDecoder("utf-8", { fatal: true }).decode(tree).split("\0")
  const guides = new Set(
    items.flatMap((item) => {
      const match = /^100644 blob [a-f0-9]+\t([\w-]+\.md)$/i.exec(item)
      return match?.[1] ? [match[1]] : []
    }),
  )
  for (const item of items) {
    if (!item) continue
    const tab = item.indexOf("\t")
    if (tab === -1) throw invalidBase()
    const path = item.slice(tab + 1)
    if (!siblings.has(path)) {
      const local = path.replace(/^(?:\.\.\/)+/, "")
      validatePath(local)
      const parts = local.split("/")
      if (parts.some((name) => name.startsWith("."))) continue
      if (
        parts[0] !== "public" &&
        (parts.slice(0, -1).some(generatedDirectory) || generatedFile(path))
      )
        continue
      if (local !== path) {
        // A deleted workspace module can redirect an unchanged import to
        // a fallback already present at the base. Keep removals from reached
        // packages conservatively, without reading unrelated live files.
        if (
          !/\.(?:[cm]?[jt]sx?|css|json)$/.test(path) ||
          lstatSync(resolve(dirname(entry), path), { throwIfNoEntry: false })
        )
          continue
      }
    }
    const [mode, type, id] = item.slice(0, tab).split(" ")
    if (
      mode === "120000" &&
      type === "blob" &&
      id &&
      oid.test(id) &&
      guideAlias(entry, source, path, id, guides)
    )
      continue
    if (mode === "120000" || mode === "160000")
      throw new Diagnostic({
        code: "VerifyBasePath",
        phase: "plan",
        source: path,
        message: `The Git baseline contains an unsupported ${mode === "120000" ? "symlink" : "submodule"}.`,
        next: "Run lapel verify --clean or choose a base with ordinary project files.",
      })
    if ((mode !== "100644" && mode !== "100755") || type !== "blob" || !id || !oid.test(id))
      throw invalidBase()
    blobs.set(path, id)
  }
  const files = new Map<string, string>()
  for (const [file, bytes] of readBlobs(entry, blobs)) files.set(file, digest(bytes))
  return { ref, commit, ...inventory(entry, files) }
}
