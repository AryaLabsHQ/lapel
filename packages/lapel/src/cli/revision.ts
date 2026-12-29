import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveThroughParent } from "../build/paths.ts"
import type { Plan } from "../plan.ts"
import { targetNames } from "../target.ts"
import { defaultOutdir } from "./cache.ts"
import { Diagnostic } from "./protocol.ts"
import { moduleResolver } from "./workspace.ts"

export function digest(data: Uint8Array | string) {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex")
}

// TSX parses a generic arrow such as <T>(x: T) => x as the start of an element.
const transpilers = new Map<string, Bun.Transpiler>(
  (["ts", "tsx", "js", "jsx"] as const).map((loader) => [loader, new Bun.Transpiler({ loader })]),
)
const ignored = new Set([
  "node_modules",
  "coverage",
  "test-results",
  ...targetNames.map(defaultOutdir),
])
export const generatedDirectory = (name: string) => ignored.has(name)
export const generatedFile = (name: string) =>
  /-[a-f0-9]{12}\.zip$/.test(name) || name.endsWith(".tsbuildinfo")
const local = (root: string, path: string) => relative(root, path).split(sep).join("/")

function styleImports(
  file: string,
  bytes: Buffer,
  resolveInput: ReturnType<typeof moduleResolver>,
) {
  // Track literal local @imports, including url(...) and nested stylesheets.
  const code = bytes.toString().replace(/\/\*[\s\S]*?\*\//g, "")
  const pattern = /@import\s+(?:url\(\s*)?(?:"([^"\n]+)"|'([^'\n]+)'|([^"'\s;)]+))/gi
  const files: string[] = []
  for (const [, double, single, plain] of code.matchAll(pattern)) {
    const path = (double ?? single ?? plain)?.replace(/(?!^)[?#].*$/, "")
    if (!path || /^([a-z]+:|\/)/i.test(path)) continue
    const local = resolve(dirname(file), path)
    if (path.endsWith(".css") && lstatSync(local, { throwIfNoEntry: false })?.isFile())
      files.push(local)
    else files.push(...resolveInput(path, dirname(file)))
  }
  return files
}

function imports(
  file: string,
  bytes: Buffer,
  root: string,
  resolveInput: ReturnType<typeof moduleResolver>,
) {
  if (file.endsWith(".css")) return styleImports(file, bytes, resolveInput)
  const suffix = /\.[cm]?([tj]sx?)$/.exec(file)?.[1]
  const transpiler = suffix && transpilers.get(suffix)
  if (!transpiler) return []
  const targets: string[] = []
  try {
    for (const { path } of transpiler.scanImports(bytes)) {
      targets.push(...resolveInput(path, dirname(file)))
    }
    // Relative browser entry declarations aren't imports. Limit probing to source literals
    // in entry/styles fields, then check the actual planner paths before claiming success.
    if (bytes.includes("../")) {
      const code = transpiler.transformSync(bytes)
      for (const [, url, path] of code.matchAll(
        /\bentry:\s*(new URL\()?["'](\.\.\/[^"'\n]+\.[cm]?[jt]sx?)["']/g,
      )) {
        if (path) targets.push(resolve(url ? dirname(file) : root, path))
      }
      for (const [styles] of code.matchAll(/\bstyles:\s*\[[^\]]+\]/g)) {
        for (const [, path] of styles.matchAll(/["'](\.\.\/[^"'\n]+\.css)["']/g))
          if (path) targets.push(resolve(root, path))
      }
    }
  } catch {
    // A malformed edit must still change the revision. Loading the plan diagnoses it.
  }
  return targets
}

export function inventory(entry: string, files: ReadonlyMap<string, string>) {
  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return {
    revision: digest(JSON.stringify([basename(entry), sorted])),
    files: Object.fromEntries(sorted),
  }
}

// Track even files the last successful plan didn't reach. Edits can change reachability,
// including when an incomplete edit temporarily prevents the entry from loading.
export function snapshot(entry: string, outdir?: string) {
  const root = realpathSync(dirname(resolve(entry)))
  const output = resolveThroughParent(outdir ?? join(root, "dist"))
  const files = new Map<string, string>()
  const importers = new Map<string, Set<string>>()
  const resolveInput = moduleResolver(root)

  function add(file: string, asset: boolean) {
    const key = local(root, file)
    if (files.has(key) || file.startsWith(output + sep)) return
    const bytes = readFileSync(file)
    files.set(key, digest(bytes))
    if (asset) return
    for (const target of imports(file, bytes, root, resolveInput)) {
      if (
        !target.includes(`${sep}node_modules${sep}`) &&
        lstatSync(target, { throwIfNoEntry: false })?.isFile()
      ) {
        const path = local(root, target)
        const parents = importers.get(path) ?? new Set()
        parents.add(key)
        importers.set(path, parents)
        add(target, false)
      }
    }
  }

  function visit(dir: string, assets: boolean) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name.startsWith(".")) continue
      const path = join(dir, item.name)
      const asset = assets || path === join(root, "public")
      if (item.isDirectory()) {
        if (!asset && (path === output || generatedDirectory(item.name))) continue
        if (!asset && lstatSync(join(path, ".lapel"), { throwIfNoEntry: false })?.isFile()) continue
        visit(path, asset)
      } else if (item.isFile()) {
        if (!asset && generatedFile(item.name)) continue
        add(path, asset)
      } else if (asset) {
        // New invalid public assets must trigger a failed rebuild, even on symlink creation.
        files.set(local(root, path), "invalid")
      }
    }
  }

  visit(root, false)
  const source = inventory(entry, files)
  return {
    ...source,
    importers: Object.fromEntries(
      Object.keys(source.files).flatMap((file) => {
        const parents = importers.get(file)
        return parents ? [[file, [...parents].sort()] as const] : []
      }),
    ),
  }
}

export const sourceRevision = (entry: string, outdir?: string) => snapshot(entry, outdir).revision

export function assertInputs(
  entry: string,
  graph: Plan,
  outdir?: string,
  files = snapshot(entry, outdir).files,
) {
  const root = realpathSync(dirname(entry))
  const paths = graph.scripts.flatMap(({ entry, activation }) =>
    activation ? [entry, activation.entry] : [entry],
  )
  if (graph.worker) paths.push(graph.worker.entry)
  for (const { entry } of graph.compute ?? []) paths.push(entry)
  for (const page of [graph.popup, graph.newTab])
    if (page) paths.push(page.entry, ...(page.styles ?? []))
  if (
    ![
      basename(entry),
      ...paths.map((path) => local(root, realpathSync(fileURLToPath(path)))),
    ].every((path) => Object.hasOwn(files, path))
  ) {
    throw new Diagnostic({
      code: "LAPEL_UNTRACKED_INPUT",
      phase: "plan",
      source: basename(entry),
      message: "An extension entry or stylesheet falls outside the tracked source files.",
      next: "Move the file under the project directory or use an explicit relative entry path.",
    })
  }
}
