import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { cp } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { unzipSync } from "fflate"
import { git, oid, readBlobs, resolveBase } from "./baseline.ts"
import { Diagnostic } from "./protocol.ts"

export interface BaselineBuild {
  readonly outdir: string
  readonly source:
    | { readonly kind: "build" }
    | { readonly kind: "ref"; readonly ref: string; readonly commit: string }
}

/** Why there is nothing to compare with. */
export const refuse = (message: string, next: string) =>
  new Diagnostic({ code: "LAPEL_BENCHMARK_BASELINE", phase: "benchmark", message, next })
const buildYourself =
  "Build that revision in its own checkout and pass the output folder to --compare."

const lockfiles = [
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
]

/** A path that stays inside the folder it is written to. */
const contained = (path: string) =>
  !/[\p{Cc}\\]/u.test(path) &&
  path.split("/").every((part) => part && part !== "." && part !== "..")

function writeInto(root: string, path: string, contents: Uint8Array) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, contents, { flag: "wx" })
}

function extractZip(source: string, outdir: string) {
  try {
    for (const [path, contents] of Object.entries(unzipSync(readFileSync(source)))) {
      if (path.endsWith("/")) continue
      if (!contained(path)) throw new Error("Unexpected archive path")
      writeInto(outdir, path, contents)
    }
  } catch {
    throw refuse(
      "The comparison ZIP could not be extracted.",
      "Pass an extension ZIP or the folder it was made from.",
    )
  }
}

/** Unpack one commit's files. Links and submodules are left out. */
function extractCommit(entry: string, root: string, commit: string, into: string) {
  const tree = git(entry, ["ls-tree", "-r", "-z", "--full-tree", commit])
  const blobs = new Map<string, string>()
  for (const item of new TextDecoder("utf-8", { fatal: true }).decode(tree).split("\0")) {
    const tab = item.indexOf("\t")
    const path = item.slice(tab + 1)
    const [mode, type, id] = item.slice(0, tab).split(" ")
    if (tab < 0 || type !== "blob" || mode === "120000") continue
    if (!id || !oid.test(id) || !contained(path))
      throw refuse("The compared revision has an unsupported file path.", buildYourself)
    blobs.set(path, id)
  }
  if (!blobs.has(relative(root, entry).split(sep).join("/")))
    throw refuse(
      "The compared revision doesn't have this extension.",
      "Choose a later revision or pass a built extension to --compare.",
    )
  for (const [path, contents] of readBlobs(entry, blobs)) writeInto(into, path, contents)
  return blobs
}

/** The lockfile that governs a project folder. */
function lockfile(root: string, project: string) {
  for (let dir = project; ; dir = dirname(dir)) {
    const path = lockfiles.map((name) => join(dir, name)).find((file) => existsSync(file))
    if (path) return { path: relative(root, path), contents: readFileSync(path) }
    if (dir === root) return
  }
}

/**
 * Reuse the installed packages without installing anything. A link to a workspace package leads
 * to that package at the compared commit.
 */
function linkPackages(root: string, into: string, manifests: Iterable<string>) {
  for (const manifest of manifests) {
    const dir = dirname(manifest)
    const installed = join(root, dir, "node_modules")
    if (!lstatSync(installed, { throwIfNoEntry: false })?.isDirectory()) continue
    const visit = (folder: string) => {
      for (const name of readdirSync(join(installed, folder))) {
        if (name.startsWith(".")) continue
        const path = join(folder, name)
        if (!folder && name.startsWith("@")) {
          visit(path)
          continue
        }
        let target = join(installed, path)
        // A package can be removed while its link stays.
        if (!existsSync(target)) continue
        target = realpathSync(target)
        const local = relative(root, target)
        if (!local.startsWith("..") && !local.split(sep).includes("node_modules")) {
          target = join(into, local)
          if (!existsSync(target)) continue
        }
        mkdirSync(join(into, dir, "node_modules", folder), { recursive: true })
        symlinkSync(target, join(into, dir, "node_modules", path))
      }
    }
    visit("")
  }
}

async function buildCommit(entry: string, ref: string, directory: string, quiet: boolean) {
  const file = realpathSync(entry)
  let commit: string
  let root: string
  try {
    commit = resolveBase(file, ref)
    root = realpathSync(git(file, ["rev-parse", "--show-toplevel"]).toString().trim())
  } catch {
    throw refuse(
      "--compare matches neither a built extension nor a local Git revision.",
      "Pass a folder with a manifest.json, an extension ZIP or a ref such as origin/main. Fetch a remote ref first.",
    )
  }
  const into = join(directory, "revision")
  mkdirSync(into)
  const blobs = extractCommit(file, root, commit, into)
  const project = dirname(file)
  const local = relative(root, project)
  const [now, then] = [lockfile(root, project), lockfile(into, join(into, local))]
  if (!now || now.path !== then?.path || !now.contents.equals(then.contents))
    throw refuse(
      "The compared revision has a different lockfile, so the installed packages may not match it.",
      buildYourself,
    )
  linkPackages(
    root,
    into,
    [...blobs.keys()].filter((path) => basename(path) === "package.json"),
  )
  const outdir = join(directory, "baseline")
  const failed = () => refuse("The compared revision did not build.", buildYourself)
  // That commit's own Lapel builds it, as it would in a checkout.
  let core: string
  try {
    core = Bun.resolveSync("@lapeljs/core", join(into, local))
  } catch {
    throw failed()
  }
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(dirname(core), "cli/lapel.ts"),
      "build",
      basename(file),
      "--outdir",
      outdir,
    ],
    {
      cwd: join(into, local),
      stdin: "ignore",
      stdout: "ignore",
      stderr: quiet ? "ignore" : "inherit",
      timeout: 120_000,
    },
  )
  if ((await child.exited) !== 0 || !existsSync(join(outdir, "manifest.json"))) throw failed()
  return { outdir, source: { kind: "ref", ref, commit } } as const
}

/** Copy, unpack or build what `--compare` names. The original stays untouched. */
export async function baselineBuild(
  entry: string,
  compare: string,
  directory: string,
  quiet: boolean,
): Promise<BaselineBuild> {
  const path = resolve(compare)
  const outdir = join(directory, "baseline")
  if (existsSync(join(path, "manifest.json"))) {
    await cp(path, outdir, { recursive: true })
  } else if (path.endsWith(".zip") && lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    mkdirSync(outdir)
    extractZip(path, outdir)
    if (!existsSync(join(outdir, "manifest.json")))
      throw refuse("The comparison ZIP has no manifest.json at its top level.", buildYourself)
  } else return buildCommit(entry, compare, directory, quiet)
  // Chrome refuses the store's signature folder in an unpacked extension.
  rmSync(join(outdir, "_metadata"), { recursive: true, force: true })
  return { outdir, source: { kind: "build" } }
}
