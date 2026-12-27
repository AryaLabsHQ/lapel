import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

function manifest(dir: string) {
  const path = join(dir, "package.json")
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof value === "object" && value) return value
  } catch {
    // The package may be in the middle of an edit. Loading it diagnoses bad manifests.
  }
}

// Bun.resolveSync caches the old package.json in a long-running dev process.
// Read the current export and include both browser and planning/test conditions.
function exportedPaths(exports: unknown, key: string) {
  function paths(value: unknown, star?: string): string[] {
    if (typeof value === "string" && value.startsWith("./"))
      return [star === undefined ? value : value.replaceAll("*", () => star)]
    if (value && typeof value === "object")
      return Object.values(value).flatMap((child) => paths(child, star))
    return []
  }
  if (
    !exports ||
    typeof exports !== "object" ||
    !Object.keys(exports).some((k) => k.startsWith("."))
  )
    return key === "." ? paths(exports) : []
  if (Object.hasOwn(exports, key)) return paths(Reflect.get(exports, key))
  return Object.entries(exports).flatMap(([pattern, value]) => {
    const [prefix, suffix] = pattern.split("*")
    if (!prefix || suffix === undefined || !key.startsWith(prefix) || !key.endsWith(suffix))
      return []
    return paths(value, key.slice(prefix.length, key.length - suffix.length))
  })
}

export function workspace(root: string) {
  for (let dir = root; ; dir = dirname(dir)) {
    const pkg = manifest(dir)
    if (pkg && "workspaces" in pkg) {
      const config = pkg.workspaces
      const patterns =
        config && typeof config === "object" && "packages" in config ? config.packages : config
      if (Array.isArray(patterns)) return members(dir, patterns)
    }
    if (dir === dirname(dir) || lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return
  }
}

interface Member {
  dir: string
  name: string
  exports: unknown
}

function members(root: string, patterns: unknown[]) {
  const include: Bun.Glob[] = []
  const exclude: Bun.Glob[] = []
  for (const pattern of patterns) {
    if (typeof pattern !== "string") continue
    const list = pattern.startsWith("!") ? exclude : include
    list.push(new Bun.Glob(pattern.replace(/^!?(?:\.\/)?/, "").replace(/\/$/, "")))
  }
  const packages = new Map<string, Member | undefined>()
  const config = join(root, "package.json")

  function readMember(dir: string) {
    const path = relative(root, dir).split(sep).join("/")
    if (!include.some((glob) => glob.match(path)) || exclude.some((glob) => glob.match(path)))
      return
    const pkg = manifest(dir)
    // The executing Lapel package has its own digest in the runner protocol.
    if (!pkg || !("name" in pkg) || typeof pkg.name !== "string" || pkg.name === "@lapeljs/core")
      return
    return { dir, name: pkg.name, exports: "exports" in pkg ? pkg.exports : undefined }
  }

  function member(file: string) {
    if (!file.startsWith(root + sep) || file.includes(`${sep}node_modules${sep}`)) return
    for (let dir = dirname(file); dir !== root; dir = dirname(dir)) {
      if (!packages.has(dir)) packages.set(dir, readMember(dir))
      const found = packages.get(dir)
      if (found) return found
    }
  }

  // A browser-only export has no Bun runtime resolution. Consult the workspace
  // link, never search installed package trees or load the package to discover it.
  function linked(path: string, from: string) {
    const name = /^(?:@[\w.-]+\/)?[\w-][\w.-]*(?=\/|$)/.exec(path)?.[0]
    if (!name) return
    for (let dir = from; dir.startsWith(root + sep) || dir === root; dir = dirname(dir)) {
      const link = join(dir, "node_modules", name)
      const stat = lstatSync(link, { throwIfNoEntry: false })
      if (!stat) continue
      if (!stat.isSymbolicLink()) return
      try {
        return member(join(realpathSync(link), "package.json"))
      } catch {
        // A broken link must not stop discovery of later imports in the file.
        return
      }
    }
  }

  function inputs(path: string, from: string, target?: string) {
    const pkg = target ? member(target) : linked(path, from)
    if (!pkg) return []
    const { dir, name } = pkg
    const key = path === name || path.startsWith(`${name}/`) ? `.${path.slice(name.length)}` : null
    const sources: string[] = []
    for (const item of key ? exportedPaths(pkg.exports, key) : []) {
      const candidate = resolve(dir, item)
      if (!candidate.startsWith(dir + sep) || candidate.includes(`${sep}node_modules${sep}`))
        continue
      try {
        // Bun can map a .js export to its TypeScript source in a workspace.
        const file = Bun.resolveSync(item, dir)
        if (file.startsWith(dir + sep)) sources.push(file)
      } catch {
        // Inactive export conditions may point to files that don't exist.
      }
    }
    if (!sources.length && target) sources.push(target)
    return [config, join(dir, "package.json"), ...sources]
  }
  return { config, member, inputs }
}
