import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { Console, Effect, Schema } from "effect"
import framework from "../../package.json" with { type: "json" }
import { type TargetName, targetLabels } from "../target.ts"
import { nativeFirefox } from "./firefox/launch.ts"
import { environmentDigest } from "./offline/environment.ts"
import {
  type EnvironmentTarget,
  environmentName,
  imageIds,
  imageLabel,
  localDocker,
} from "./offline/images.ts"
import { firefoxNativeSetup, safariSetup } from "./protocol.ts"
import { emit } from "./report.ts"
import { safariNativeSetup } from "./safari/fixture.ts"

type Check = {
  status: "present" | "missing" | "incompatible" | "unverified" | "unsupported"
  required: boolean
  message: string
  next?: string
  version?: string
  missingTools?: string[]
}

function file(path: string | null, mode = constants.R_OK) {
  if (!path) return false
  try {
    accessSync(path, mode)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// Bun's resolver can fall back to its global cache. Only count installed
// dependencies, including hoisted packages in the enclosing workspace.
function nearest(root: string, name: string) {
  for (let dir = root; ; dir = dirname(dir)) {
    const path = join(dir, name)
    if (existsSync(path)) return path
    if (dirname(dir) === dir || existsSync(join(dir, ".git"))) return
  }
}

const Manifest = Schema.Struct({ name: Schema.String, version: Schema.String })

function dependency(root: string, name: string, required: boolean, range?: string): Check {
  const path = nearest(root, join("node_modules", name, "package.json"))
  const next = `Install ${name}${range ? `@${range}` : ""} in the project.`
  if (!path || !file(path) || (name === "typescript" && !file(join(dirname(path), "bin/tsc"))))
    return { status: "missing", required, message: `No local ${name} installation found.`, next }
  try {
    const pkg = Schema.decodeUnknownSync(Manifest)(JSON.parse(readFileSync(path, "utf8")))
    // Package metadata is project-controlled. Never print arbitrary version strings.
    const version = /^(\d{1,9}\.\d{1,9}\.\d{1,9})(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.exec(
      pkg.version,
    )?.[1]
    if (pkg.name === name && version) {
      if (range && !Bun.semver.satisfies(version, range))
        return {
          status: "incompatible",
          required,
          version,
          message: `${name} ${version} does not match ${range}.`,
          next,
        }
      return { status: "present", required, version, message: `${name} ${version}` }
    }
  } catch {
    // The diagnostic must not include parser output, file contents or paths.
  }
  return {
    status: "incompatible",
    required,
    message: `Cannot confirm a stable ${name} version.`,
    next,
  }
}

const Config = Schema.Struct({
  extends: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  compilerOptions: Schema.optionalKey(
    Schema.Struct({
      strict: Schema.optionalKey(Schema.Boolean),
      strictNullChecks: Schema.optionalKey(Schema.Boolean),
      exactOptionalPropertyTypes: Schema.optionalKey(Schema.Boolean),
    }),
  ),
})

function configuration(root: string): Check {
  const path = join(root, "tsconfig.json")
  const next =
    "Enable strict, strictNullChecks and exactOptionalPropertyTypes in the adjacent tsconfig.json."
  if (!existsSync(path))
    return {
      status: "missing",
      required: false,
      message: "Without an adjacent tsconfig.json, verify skips typechecking.",
      next,
    }
  if (file(path)) {
    try {
      const config = Schema.decodeUnknownSync(Config)(Bun.JSONC.parse(readFileSync(path, "utf8")))
      const options = config.compilerOptions
      const flags = [options?.strict, options?.exactOptionalPropertyTypes]
      if (
        options?.strictNullChecks === false ||
        flags.includes(false) ||
        (!config.extends && flags.includes(undefined))
      )
        return {
          status: "incompatible",
          required: true,
          message: "The project lacks strict optional property checks.",
          next,
        }
      if (config.extends && (flags.includes(undefined) || options?.strictNullChecks === undefined))
        return {
          status: "unverified",
          required: false,
          message: "Inherited compiler options were not evaluated.",
          next: "Review the effective strict, strictNullChecks and exactOptionalPropertyTypes settings with tsc --showConfig.",
        }
      return {
        status: "present",
        required: true,
        message: "Strict optional property checks enabled.",
      }
    } catch {
      // Do not expose source snippets from a configuration parse error.
    }
  }
  return {
    status: "incompatible",
    required: true,
    message: "Cannot read compiler options.",
    next: "Check the adjacent tsconfig.json for JSON syntax and boolean compiler options.",
  }
}

function tool(found: boolean, name: string, next: string): Check {
  return found
    ? { status: "present", required: false, message: `${name} detected.` }
    : { status: "missing", required: false, message: `${name} unavailable.`, next }
}

export async function browserCheck(target: TargetName): Promise<Check> {
  switch (target) {
    case "chrome": {
      // Avoid resolving an absent package through Bun's auto-install fallback.
      const playwright = nearest(import.meta.dir, "node_modules/playwright/package.json")
      const chromium = playwright && (await import("playwright").catch(() => undefined))?.chromium
      if (!chromium)
        return tool(
          false,
          "Playwright",
          "Restore Lapel's dependencies with bun install --frozen-lockfile.",
        )
      return tool(
        file(chromium.executablePath(), constants.X_OK),
        "Playwright Chromium",
        `Run bunx playwright@${framework.dependencies.playwright} install --no-shell chromium.`,
      )
    }
    case "firefox":
      return tool(
        file(process.env.LAPEL_FIREFOX_EXECUTABLE_PATH || Bun.which("firefox"), constants.X_OK),
        "Firefox executable (requires 153+)",
        "Install Firefox 153+ on PATH or set LAPEL_FIREFOX_EXECUTABLE_PATH.",
      )
    case "safari":
      return tool(
        process.platform === "darwin" && file("/usr/bin/safaridriver", constants.X_OK),
        "SafariDriver (requires Safari 27+ and Remote Automation)",
        safariSetup,
      )
  }
}

function native(target: TargetName): Check {
  if (target === "safari")
    return {
      status: "unsupported",
      required: false,
      message: "SafariDriver cannot trigger extension actions.",
      next: safariNativeSetup,
    }
  const missing = ["Xvfb", "xdotool", "xclip"].filter((name) => !Bun.which(name))
  const isolated = process.platform === "linux" && (target === "chrome" || nativeFirefox())
  return {
    missingTools: missing,
    ...tool(
      isolated && !missing.length,
      `Isolated Linux input${missing.length ? ` (missing ${missing.join(", ")})` : ""}`,
      target === "firefox"
        ? `${firefoxNativeSetup} Or run lapel verify --offline --target firefox.`
        : "Use Linux with Xvfb, xdotool and xclip, or run Chrome verification with --offline.",
    ),
  }
}

function lockfile(root: string): Check {
  const lock = nearest(root, "bun.lock")
  return tool(
    !!lock && !!lstatSync(lock, { throwIfNoEntry: false })?.isFile() && file(lock),
    "Regular bun.lock",
    "Prepare a frozen bun.lock in the project or its workspace for offline verification.",
  )
}

// Read-only: asks the local engine what exists. Never builds or starts anything.
async function environments() {
  const install = (name: EnvironmentTarget) => `bun lapel browsers install --target ${name}`
  let docker: string[] | undefined
  try {
    docker = await localDocker(undefined, 5000)
    await imageIds(docker, `label=${imageLabel}`)
  } catch {
    docker = undefined
  }
  async function environment(name: EnvironmentTarget): Promise<Check> {
    const label = `${targetLabels[name]} offline environment`
    const unverified: Check = {
      status: "unverified",
      required: false,
      message: `${label} was not checked.`,
      next: `Start Docker, then run ${install(name)}.`,
    }
    if (!docker) return unverified
    try {
      const reference = environmentName(name, environmentDigest(name))
      const [image] = await imageIds(docker, `reference=${reference}`)
      return image
        ? { status: "present", required: false, message: `${label} is ready.` }
        : {
            status: "missing",
            required: false,
            message: `${label} is not built.`,
            next: `Run ${install(name)}. The first offline run also builds it.`,
          }
    } catch {
      return unverified
    }
  }
  return {
    engine: tool(
      !!docker,
      "Local Docker engine",
      "Start Docker with a local Unix socket and verify docker context inspect.",
    ),
    chromeEnvironment: await environment("chrome"),
    firefoxEnvironment: await environment("firefox"),
  }
}

async function diagnose(entry: string, target: TargetName) {
  const root = dirname(entry)
  const tsconfig = configuration(root)
  const bun = Bun.semver.satisfies(Bun.version, ">=1.5.0")
  const checks = {
    entry: {
      ...tool(
        file(entry),
        "Extension entry",
        "Pass the extension definition path or run from the directory containing extension.ts.",
      ),
      required: true,
    },
    bun: {
      status: bun ? "present" : "incompatible",
      required: true,
      message: `Bun ${Bun.version}`,
      version: Bun.version,
      ...(!bun && { next: "Use Bun 1.5.0." }),
    },
    lapel: dependency(root, framework.name, true, framework.version),
    effect: dependency(root, "effect", true, framework.peerDependencies.effect),
    tsconfig,
    typescript: dependency(root, "typescript", tsconfig.status !== "missing"),
    browser: await browserCheck(target),
    native: native(target),
    docker: tool(
      !!Bun.which("docker"),
      "Docker CLI",
      "For offline Chrome or Firefox, install Docker with a local Unix socket.",
    ),
    ...(await environments()),
    lockfile: lockfile(root),
  } satisfies Record<string, Check>
  const ok = Object.values(checks).every((check) => !check.required || check.status === "present")
  const plan = [checks.entry, checks.bun, checks.lapel, checks.effect].every(
    (check) => check.status === "present",
  )
  const local = ok && checks.browser.status === "present"
  return {
    ok,
    target,
    mode: "static",
    checks,
    capabilities: {
      plan,
      typecheck: plan && tsconfig.status === "present" && checks.typescript.status === "present",
      local,
      native: local && checks.native.status === "present",
      offline:
        ok &&
        target !== "safari" &&
        checks.docker.status === "present" &&
        checks.lockfile.status === "present",
    },
  }
}

export function runDoctor(entry: string, target: TargetName, json: boolean) {
  return Effect.promise(() => diagnose(entry, target)).pipe(
    Effect.flatMap((result) => {
      if (json) return emit("doctor", true, result)
      if (!result.ok) process.exitCode = 1
      const checks: Record<string, Check> = result.checks
      const detected = Object.entries(result.capabilities).flatMap(([name, found]) =>
        found ? [name] : [],
      )
      return Console.log(
        [
          `${targetLabels[target]} prerequisites · ${result.ok ? "required checks passed" : "action required"}`,
          ...Object.entries(checks).map(
            ([name, check]) =>
              `${name}  ${check.status}${check.required ? "" : " (optional)"}  ${check.message}${check.next ? `\n  ${check.next}` : ""}`,
          ),
          detected.length
            ? `Detected prerequisites for ${detected.join(", ")}.`
            : "Fix the required project checks first.",
          "Static checks only. Browser versions and automation access were not tested.",
        ].join("\n"),
      )
    }),
  )
}
