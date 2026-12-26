import { dirname } from "node:path"
import { Diagnostic } from "./protocol.ts"
import { digest, generatedDirectory, generatedFile, inventory } from "./revision.ts"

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
function git(entry: string, args: string[], input?: string) {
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

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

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
      message: "Changed verification requires project-relative paths inside the entry directory.",
      next: "Move external inputs under the project directory or run verify --clean.",
    })
}

export function gitBaseline(entry: string, ref: string) {
  const commit = resolveBase(entry, ref)
  const tree = git(entry, ["ls-tree", "-r", "-z", commit, "--", "."])
  const blobs = new Map<string, string>()
  for (const item of new TextDecoder("utf-8", { fatal: true }).decode(tree).split("\0")) {
    if (!item) continue
    const tab = item.indexOf("\t")
    if (tab === -1) throw invalidBase()
    const path = item.slice(tab + 1)
    validatePath(path)
    const parts = path.split("/")
    if (parts.some((name) => name.startsWith("."))) continue
    if (
      parts[0] !== "public" &&
      (parts.slice(0, -1).some(generatedDirectory) || generatedFile(path))
    )
      continue
    const [mode, type, id] = item.slice(0, tab).split(" ")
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
  if (blobs.size) {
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
      files.set(file, digest(bytes.subarray(line + 1, end)))
      offset = end + 1
    }
    if (offset !== bytes.length) throw invalidBase()
  }
  return { ref, commit, ...inventory(entry, files) }
}
