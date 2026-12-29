import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function manifest(dir: string, name = "package.json") {
  const path = join(dir, name)
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
  try {
    const value: unknown = Bun.JSONC.parse(readFileSync(path, "utf8"))
    if (record(value)) return value
  } catch {
    // The package may be in the middle of an edit. Loading it diagnoses bad manifests.
  }
}

// Bun.resolveSync caches package.json and tsconfig.json in a long-running dev
// process. Read the current route, including browser and planning/test branches.
function paths(value: unknown, star?: string): string[] {
  if (typeof value === "string")
    return [star === undefined ? value : value.replaceAll("*", () => star)]
  if (!value || typeof value !== "object") return []
  return Object.entries(value).flatMap(([key, child]) =>
    key === "types" || key.startsWith("types@") ? [] : paths(child, star),
  )
}

function mappedPaths(map: unknown, key: string) {
  if (!record(map) || (key === "." && !Object.keys(map).some((k) => k.startsWith("."))))
    return key === "." ? paths(map) : []
  if (Object.hasOwn(map, key)) return paths(map[key])
  return Object.entries(map).flatMap(([pattern, value]) => {
    const [prefix, suffix] = pattern.split("*")
    if (
      prefix === undefined ||
      suffix === undefined ||
      !key.startsWith(prefix) ||
      !key.endsWith(suffix)
    )
      return []
    return paths(value, key.slice(prefix.length, key.length - suffix.length))
  })
}

function resolveModule(path: string, from: string) {
  try {
    return Bun.resolveSync(path, from)
  } catch {
    // Browser-only exports have no Bun runtime resolution.
    return
  }
}

const pnpmConfig = "pnpm-workspace.yaml"

function pnpmPackages(dir: string) {
  const path = join(dir, pnpmConfig)
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
  try {
    const value: unknown = Bun.YAML.parse(readFileSync(path, "utf8"))
    if (record(value)) return value.packages
  } catch {
    // The file may be in the middle of an edit.
  }
}

export function workspace(root: string) {
  for (let dir = root; ; dir = dirname(dir)) {
    const config = manifest(dir)?.workspaces
    const patterns = record(config) ? config.packages : config
    if (Array.isArray(patterns)) return members(dir, patterns, root, "package.json")
    const packages = pnpmPackages(dir)
    if (Array.isArray(packages)) return members(dir, packages, root, pnpmConfig)
    if (dir === dirname(dir) || lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return
  }
}

interface Member {
  dir: string
  name: string
  manifest: Record<string, unknown>
  compiler: Record<string, unknown> | undefined
}

function members(root: string, patterns: unknown[], project: string, declaredIn: string) {
  const include: Bun.Glob[] = []
  const exclude: Bun.Glob[] = []
  for (const pattern of patterns) {
    if (typeof pattern !== "string") continue
    const list = pattern.startsWith("!") ? exclude : include
    list.push(new Bun.Glob(pattern.replace(/^!?(?:\.\/)?/, "").replace(/\/$/, "")))
  }
  const packages = new Map<string, Member | undefined>()
  const config = join(root, declaredIn)

  function readMember(dir: string) {
    const path = relative(root, dir).split(sep).join("/")
    if (!include.some((glob) => glob.match(path)) || exclude.some((glob) => glob.match(path)))
      return
    const pkg = manifest(dir)
    // The executing Lapel package has its own digest in the runner protocol.
    if (!pkg || typeof pkg.name !== "string" || pkg.name === "@lapeljs/core") return
    const compiler = manifest(dir, "tsconfig.json")?.compilerOptions
    return { dir, name: pkg.name, manifest: pkg, compiler: record(compiler) ? compiler : undefined }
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

  function inputs(path: string, from: string) {
    const sources = new Set<string>()
    const seen = new Set<string>()

    function include(pkg: Member) {
      if (pkg.dir === project) return
      sources.add(config)
      sources.add(join(pkg.dir, "package.json"))
      sources.add(join(pkg.dir, "tsconfig.json"))
    }

    function add(file: string, pkg: Member | undefined, explicit = false) {
      if (!explicit && !pkg && !file.startsWith(project + sep)) return false
      if (pkg) include(pkg)
      sources.add(file)
      if (pkg) remap(pkg, file)
      return true
    }

    function mapped(pkg: Member, specifier: string) {
      if (!specifier.startsWith(".")) {
        visit(specifier, pkg.dir)
        return
      }
      const candidate = resolve(pkg.dir, specifier)
      if (!candidate.startsWith(pkg.dir + sep) || candidate.includes(`${sep}node_modules${sep}`))
        return
      const file = lstatSync(candidate, { throwIfNoEntry: false })?.isFile()
        ? realpathSync(candidate)
        : resolveModule(specifier, pkg.dir)
      if (file?.startsWith(pkg.dir + sep)) add(file, pkg)
    }

    function remap(pkg: Member, file: string) {
      const browser = pkg.manifest.browser
      if (!record(browser)) return
      const key = file.startsWith(pkg.dir + sep)
        ? `./${relative(pkg.dir, file).split(sep).join("/")}`
        : file
      const target = browser[key]
      if (typeof target !== "string" || seen.has(`browser:${pkg.dir}/${key}`)) return
      seen.add(`browser:${pkg.dir}/${key}`)
      mapped(pkg, target)
    }

    function visit(specifier: string, dir: string) {
      const id = `${dir}\0${specifier}`
      if (seen.has(id)) return
      seen.add(id)
      const owner = member(join(dir, "package.json"))
      if (owner) {
        remap(owner, specifier.startsWith(".") ? resolve(dir, specifier) : specifier)
        if (specifier.startsWith("#")) {
          const routes = mappedPaths(owner.manifest.imports, specifier)
          for (const target of routes) mapped(owner, target)
          if (routes.length) return
        }
        const { compiler } = owner
        if (compiler && !specifier.startsWith(".")) {
          const base = typeof compiler.baseUrl === "string" ? compiler.baseUrl : "."
          // A later, more specific alias can win in the browser bundle.
          let matched = false
          for (const route of mappedPaths(compiler.paths, specifier)) {
            const file = resolveModule(resolve(owner.dir, base, route), owner.dir)
            if (file && add(file, member(file))) matched = true
          }
          if (matched) return
        }
      }

      // Resolving a bare package through Bun first can cache its runtime
      // main entry for a subsequent browser build in the same process.
      const matches = (pkg: Member) =>
        specifier === pkg.name || specifier.startsWith(`${pkg.name}/`)
      const link = owner && matches(owner) ? owner : linked(specifier, dir)
      if (link && matches(link)) {
        include(link)
        const key = `.${specifier.slice(link.name.length)}`
        const { exports, main, module, browser } = link.manifest
        if (exports) {
          for (const route of mappedPaths(exports, key)) mapped(link, route)
        } else if (key === ".") {
          for (const value of [main ?? "./index", module, browser]) {
            if (typeof value === "string")
              mapped(link, value.startsWith(".") ? value : `./${value}`)
          }
        } else {
          mapped(link, key)
        }
        return
      }
      const target = resolveModule(specifier, dir)
      if (target) add(target, member(target), specifier.startsWith("."))
    }
    visit(path, from)
    return [...sources]
  }
  return { config, member, inputs }
}

export function moduleResolver(root: string) {
  const members = workspace(root)
  if (members) return members.inputs
  return (path: string, from: string) => {
    const target = resolveModule(path, from)
    return target && (path.startsWith(".") || target.startsWith(root + sep)) ? [target] : []
  }
}
