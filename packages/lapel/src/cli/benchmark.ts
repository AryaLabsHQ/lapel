import { existsSync, mkdtempDisposableSync, realpathSync } from "node:fs"
import { availableParallelism, loadavg, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Schema } from "effect"
import { type Scenario, Suite } from "../testing/benchmark.ts"
import { type BaselineBuild, baselineBuild, refuse } from "./benchmark-baseline.ts"
import { benchmarkBuild, type Times, Unopened } from "./benchmark-chrome.ts"
import { readManifest, startupSize } from "./benchmark-size.ts"
import { Diagnostic, DiagnosticFields } from "./protocol.ts"
import { Catalog, compileReport, projectReport, required } from "./report.ts"
import { sourceRevision } from "./revision.ts"

export const benchmarkFile = "lapel.benchmarks.ts"

export const modes = ["cold", "warm"] as const
type Mode = (typeof modes)[number]

interface Options {
  readonly scenario: string | undefined
  readonly compare: string | undefined
  readonly rounds: Readonly<Record<Mode, number>>
  readonly json: boolean
  readonly signal: AbortSignal
}

const problem = (
  code: string,
  message: string,
  next: string,
  details: Partial<typeof DiagnosticFields.Type> = {},
) => new Diagnostic({ code, phase: "benchmark", message, next, ...details })

const Loaded = Schema.Union([
  Schema.Struct({ suite: Suite }),
  Schema.Struct({ invalid: Schema.String }),
])

async function loadSuite(entry: string, quiet: boolean) {
  const path = join(dirname(entry), benchmarkFile)
  const source = benchmarkFile
  if (!existsSync(path))
    throw problem(
      "LAPEL_BENCHMARK_MISSING",
      `There is no ${benchmarkFile} beside the extension definition.`,
      "Default-export Benchmark.make({ scenarios: [...] }) from it. See bun lapel api Benchmark.make.",
      { source },
    )
  const reply = Promise.withResolvers<unknown>()
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, "benchmark-worker.ts"), path],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: quiet ? "ignore" : "inherit",
      timeout: 30_000,
      killSignal: "SIGKILL",
      ipc: reply.resolve,
      onExit: () => reply.resolve(undefined),
    },
  )
  const loaded = Schema.decodeUnknownOption(Loaded)(await reply.promise)
  child.kill()
  if (loaded._tag === "None")
    throw problem(
      "LAPEL_BENCHMARK_LOAD",
      `Could not load ${benchmarkFile}.`,
      "Check its imports and default export, or run the command without --json to see the error.",
      { source },
    )
  if ("invalid" in loaded.value)
    throw problem(
      "LAPEL_BENCHMARK_INVALID",
      "A benchmark declaration is invalid.",
      "Use distinct scenario names, a condition in every ready list and only the documented fields.",
      { source, ...(loaded.value.invalid && { field: loaded.value.invalid }) },
    )
  return loaded.value.suite
}

const types = {
  newTab: "Chrome.NewTab",
  popup: "Browser.Popup",
  content: "Browser.ContentScript",
} as const

function requireResources(scenarios: readonly Scenario[], { nodes }: typeof Catalog.Type) {
  for (const { id, kind, name } of scenarios) {
    const node = nodes.find((node) => node.id === id)
    if (node?.type === types[kind] && (kind !== "content" || node.automatic)) continue
    throw problem(
      "LAPEL_BENCHMARK_RESOURCE",
      `Scenario ${name} doesn't name a page this extension opens.`,
      "Target the new tab page, the popup or an automatic content script that extension.ts declares.",
      { source: benchmarkFile, resource: id },
    )
  }
}

const round = (value: number) => Math.round(value * 10) / 10
export function median(values: readonly number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  // The two middle values, which are the same one for an odd count.
  const low = sorted[Math.ceil(sorted.length / 2) - 1] ?? 0
  const high = sorted[Math.floor(sorted.length / 2)] ?? 0
  return (low + high) / 2
}
/** Nearest rank, so the result is always a time that was measured. */
export const p90 = (values: readonly number[]) =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.9) - 1] ?? 0

/** Summarize each moment over the opens that reached it. */
export function summarize(opens: readonly Times[], names: readonly string[]) {
  return Object.fromEntries(
    names.flatMap((name) => {
      const samples = opens.flatMap((times) => {
        const time = times[name]
        return time === undefined ? [] : [round(time)]
      })
      return samples.length
        ? [[name, { median: round(median(samples)), p90: p90(samples), samples }]]
        : []
    }),
  )
}
type Summary = ReturnType<typeof summarize>

/** Medians closer than this are the machine's noise, whatever their ratio. */
const noise = 5

export function change(current: Summary, baseline: Summary) {
  return Object.fromEntries(
    Object.entries(current).flatMap(([name, { median }]) => {
      const before = baseline[name]?.median
      return before
        ? [[name, { ms: round(median - before), percent: round((median / before - 1) * 100) }]]
        : []
    }),
  )
}

export interface LimitResult {
  readonly scenario: string
  readonly limit: string
  readonly unit: "ms" | "bytes" | "percent"
  readonly allowed: number
  readonly actual: number
  readonly ok: boolean
}

type Measured = Awaited<ReturnType<typeof measureScenario>>

export function limits(
  { name, budget = {} }: Scenario,
  measured: Omit<Measured, "chrome">,
  regression: Suite["regression"] = {},
) {
  const results: LimitResult[] = []
  const add = (
    limit: string,
    unit: LimitResult["unit"],
    allowed: number | undefined,
    actual: number | undefined,
    ok?: boolean,
  ) => {
    if (allowed === undefined || actual === undefined) return
    results.push({ scenario: name, limit, unit, allowed, actual, ok: ok ?? actual <= allowed })
  }
  for (const size of ["bytes", "gzip"] as const)
    add(`budget.startup.${size}`, "bytes", budget.startup?.[size], measured.startup.current[size])
  add("regression.startup", "percent", regression.startup, measured.startup.percent)
  for (const mode of modes) {
    const ready = measured[mode]?.current.ready
    for (const at of ["median", "p90"] as const)
      add(`budget.${mode}.${at}`, "ms", budget[mode]?.[at], ready?.[at])
    const slower = measured[mode]?.change?.ready
    const allowed = regression[mode]
    if (slower && allowed !== undefined)
      add(
        `regression.${mode}`,
        "percent",
        allowed,
        slower.percent,
        slower.percent <= allowed || slower.ms < noise,
      )
  }
  return results
}

function unopened(error: Unopened, scenario: Scenario, build: "current" | "baseline") {
  const { reason, conditions } = error
  const where = `Scenario ${scenario.name}${build === "baseline" ? " on the compared build" : ""}`
  const details = {
    source: benchmarkFile,
    resource: scenario.id,
    ...(conditions[0] && { field: conditions[0] }),
    ...(conditions.length > 1 && { related: conditions }),
  }
  const code = "LAPEL_BENCHMARK_OPEN"
  switch (reason) {
    case "invalid":
      return problem(
        code,
        `${where} has an invalid selector.`,
        "Correct the CSS selector.",
        details,
      )
    case "storage":
      return problem(
        code,
        `${where} could not store its fixture.`,
        "Check that the extension declares storage and that the values fit Chrome's quotas.",
        details,
      )
    case "timeout":
      return problem(
        code,
        `${where} was not ready within 15 seconds.`,
        "Check the unmet conditions in field and related against the page and its stored data.",
        details,
      )
    default:
      return problem(
        code,
        `${where} did not open its page.`,
        "Check that the build has this page and that it opens in lapel dev.",
        details,
      )
  }
}

interface Build {
  readonly name: "current" | "baseline"
  readonly outdir: string
}

/** Let the builds take turns within each round and swap who goes first. */
export function turns<A>(builds: readonly A[], round: number) {
  const first = round % builds.length
  return [...builds.slice(first), ...builds.slice(0, first)]
}

/** Someone else's folder or ZIP can lack a manifest field or a file it names. */
function readSize(outdir: string, scenario: Scenario, build: Build["name"]) {
  try {
    return startupSize(outdir, scenario)
  } catch (error) {
    if (build === "current") throw error
    throw refuse(
      "The compared build has an unreadable manifest or a missing file.",
      "Pass a complete Chrome build that loads as an unpacked extension.",
    )
  }
}

/** Opens that only fill Chrome's caches. */
const discarded = 2

async function measureScenario(
  scenario: Scenario,
  builds: readonly Build[],
  { rounds, signal }: Options,
  directory: string,
) {
  const sizes = builds.map(({ name, outdir }) => {
    const size = readSize(outdir, scenario, name)
    if (!size) throw unopened(new Unopened("unopened"), scenario, name)
    return size
  })
  const [current, before] = sizes
  if (!current) throw new Error("Expected a build")
  const startup = {
    current,
    ...(before && {
      baseline: before,
      percent: round((current.gzip / before.gzip - 1) * 100),
    }),
  }
  const names = [
    "contentful",
    "scripts",
    ...Object.keys(scenario.milestones ?? {}),
    "ready",
    "shown",
    "settled",
  ]
  await using cleanup = new AsyncDisposableStack()
  const attempt = async <A>(build: Build, run: () => Promise<A>) => {
    signal.throwIfAborted()
    try {
      return await run()
    } catch (error) {
      throw error instanceof Unopened ? unopened(error, scenario, build.name) : error
    }
  }
  const browsers: { build: Build; run: Awaited<ReturnType<typeof benchmarkBuild>> }[] = []
  if (rounds.cold || rounds.warm)
    for (const build of builds)
      browsers.push({
        build,
        run: cleanup.use(
          await attempt(build, () => benchmarkBuild(build.outdir, scenario, directory)),
        ),
      })
  async function measure(mode: Mode) {
    if (!rounds[mode]) return
    const opens: Record<Build["name"], Times[]> = { current: [], baseline: [] }
    for (let round = mode === "warm" ? -discarded : 0; round < rounds[mode]; round++)
      for (const { build, run } of turns(browsers, round + discarded)) {
        const times = await attempt(build, run[mode])
        if (round >= 0) opens[build.name].push(times)
      }
    const current = summarize(opens.current, names)
    if (!opens.baseline.length) return { current }
    const baseline = summarize(opens.baseline, names)
    return { current, baseline, change: change(current, baseline) }
  }
  // Finish every cold round first. A running warm browser would compete with it.
  const cold = await measure("cold")
  const warm = await measure("warm")
  return {
    chrome: browsers[0]?.run.version,
    startup,
    ...(cold && { cold }),
    ...(warm && { warm }),
  }
}

export async function runBenchmark(entry: string, options: Options) {
  const { rounds, scenario: selected, compare, json, signal } = options
  if (modes.some((mode) => rounds[mode] < 0 || rounds[mode] > 1000))
    throw required("--cold and --warm from 0 to 1000")
  if (compare !== undefined && !compare.trim()) throw required("a build or Git ref for --compare")
  const suite = await loadSuite(entry, json)
  const scenarios = suite.scenarios.filter(({ name }) => !selected || name === selected)
  if (!scenarios.length)
    throw problem(
      "LAPEL_BENCHMARK_SCENARIO",
      "No benchmark scenario has this name.",
      "Choose one of the expected names.",
      { expected: suite.scenarios.map(({ name }) => name) },
    )
  const decodeFailure = Schema.decodeUnknownSync(DiagnosticFields)
  const inspection = await projectReport("inspect", entry)
  if (!inspection.ok) throw new Diagnostic(decodeFailure(inspection))
  const catalog = Schema.decodeUnknownSync(Catalog)(inspection)
  requireResources(scenarios, catalog)

  using temporary = mkdtempDisposableSync(join(realpathSync(tmpdir()), "lapel-benchmark-"))
  const directory = temporary.path
  const builds: Build[] = [{ name: "current", outdir: join(directory, "current") }]
  const compiled = await compileReport("build", entry, "chrome", join(directory, "current"))
  if (!compiled.ok) throw new Diagnostic(decodeFailure(compiled))
  const { revision } = catalog
  if (sourceRevision(entry) !== revision)
    throw problem(
      "LAPEL_STALE",
      "Sources changed while the extension was building.",
      "Run the benchmark again after saving the project.",
    )
  signal.throwIfAborted()
  let baseline: BaselineBuild | undefined
  if (compare !== undefined) {
    baseline = await baselineBuild(entry, compare, directory, json)
    builds.push({ name: "baseline", outdir: baseline.outdir })
  }

  let chrome: string | undefined
  const results: LimitResult[] = []
  const reports = []
  for (const scenario of scenarios) {
    if (!json && process.stderr.isTTY) console.error(`Measuring ${scenario.name}…`)
    const { chrome: version, ...measured } = await measureScenario(
      scenario,
      builds,
      options,
      directory,
    )
    chrome ??= version
    results.push(...limits(scenario, measured, suite.regression))
    reports.push({ name: scenario.name, kind: scenario.kind, id: scenario.id, ...measured })
  }
  const failed = results.filter(({ ok }) => !ok)
  return {
    ok: failed.length === 0,
    target: "chrome" as const,
    entry: basename(entry),
    revision,
    version: readManifest(join(directory, "current")).version,
    ...(baseline && {
      baseline: { ...baseline.source, version: readManifest(baseline.outdir).version },
    }),
    ...(chrome && { chrome }),
    platform: process.platform,
    arch: process.arch,
    // Other work slows every open. A load well above the core count explains scattered samples.
    cpus: availableParallelism(),
    load: round(loadavg()[0] ?? 0),
    rounds,
    scenarios: reports,
    limits: results,
    ...(failed.length && {
      code: "LAPEL_BENCHMARK_LIMIT",
      phase: "benchmark",
      message: "A budget or regression limit was exceeded.",
      next: "Compare limits with ok false against the scenario's measurements.",
    }),
  }
}
export type BenchmarkReport = Awaited<ReturnType<typeof runBenchmark>>
