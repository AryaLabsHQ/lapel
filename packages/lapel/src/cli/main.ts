import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Option } from "effect"
import { Argument, CliConfig, CliError, CliOutput, Command, Flag } from "effect/cli"
import { version } from "../../package.json" with { type: "json" }
import { BuildError, type Plan, plan } from "../build/index.ts"
import { targetNames } from "../target.ts"
import { testLayers } from "../testing.ts"
import { compile } from "./archive.ts"
import { browsers } from "./browsers.ts"
import { defaultOutdir, workdir } from "./cache.ts"
import { create } from "./create.ts"
import { localPath } from "./discovery/sources.ts"
import { load } from "./load.ts"
import {
  Diagnostic,
  firefoxNativeSetup,
  installationIssue,
  matchesId,
  safariSetup,
} from "./protocol.ts"
import {
  compileReport,
  emit,
  failure,
  projectReport,
  report,
  required,
  validatedCatalog,
} from "./report.ts"
import { sourceRevision } from "./revision.ts"
import { safariNativeSetup } from "./safari/fixture.ts"
import { describeSizes, measure } from "./size.ts"

const entry = Argument.String("entry").pipe(
  Argument.withDefault("extension.ts"),
  Argument.withDescription("Extension definition, defaults to extension.ts"),
)
const target = Flag.Literals("target", targetNames).pipe(
  Flag.withDefault("chrome"),
  Flag.withDescription("Browser target, defaults to chrome"),
)

const output = {
  entry,
  target,
  outdir: Flag.String("outdir").pipe(
    Flag.optional,
    Flag.withDescription(
      "Output directory relative to the entry module (dist for Chrome, dist-<target> otherwise)",
    ),
  ),
}

function diagnostic(cause: unknown) {
  if (cause instanceof CliError.UserError) return cause
  if (cause instanceof BuildError && cause.cause instanceof AggregateError) {
    return new CliError.UserError({ cause, userMessage: cause.cause.errors.join("\n") })
  }
  return new CliError.UserError({ cause })
}

function describe(graph: Plan, root: string) {
  const gestures = graph.bindings.filter((edge) => edge.requiresUserGesture)
  const hosts = Object.entries(graph.worker?.hosts ?? {})
  const automatic = graph.scripts.flatMap(({ id, automatic, activation }) => {
    if (!automatic) return []
    const { runAt, matches, world, broadAccess } = automatic
    return [
      `  ${id}  ${runAt}  ${matches.join(", ")}${world ? `  ${world} world` : ""}`,
      ...(broadAccess === undefined ? [] : [`    broad access  ${broadAccess}`]),
      ...(activation
        ? [`    activation  ${localPath(root, activation.entry)}  ${activation.load}`]
        : []),
    ]
  })
  const { newTab, popup } = graph
  const runs = new Map(
    [popup, newTab, ...graph.scripts].flatMap((host) =>
      (host && "actions" in host ? (host.entries ?? []) : (host?.commands ?? [])).map(
        ({ id, role }) => [id, role && role !== "subscription" ? `  ${role}` : ""],
      ),
    ),
  )
  const topFrame = new Set(graph.menus.flatMap(({ name, frame }) => (frame ? [name] : [])))
  return [
    `${graph.manifest.name} ${graph.manifest.version}`,
    `Target  ${graph.target.name}`,
    ...graph.resources.map(({ type, id }) => {
      const top = type === "Browser.ContextMenu" && topFrame.has(id.slice(id.indexOf("/") + 1))
      return `  ${type}  ${id}${top ? "  frame top" : ""}${runs.get(id.slice(id.indexOf("/") + 1)) ?? ""}`
    }),
    ...(newTab
      ? [
          `New tab  ${newTab.id}  ${localPath(root, newTab.entry)}`,
          ...(newTab.commands ?? []).map(({ id }) => `  ${id}${runs.get(id) ?? ""}`),
        ]
      : []),
    ...(graph.omissions.length
      ? [
          "Omissions",
          ...graph.omissions.map(({ resource, field, capability, reason }) =>
            [resource, field, capability, reason].filter(Boolean).join("  "),
          ),
        ]
      : []),
    "Permissions",
    ...Object.entries(graph.permissions).flatMap(([name, reasons]) =>
      reasons.map((reason) => `  ${name}  ${reason}`),
    ),
    ...(hosts.length
      ? [
          `Host permissions for ${graph.worker?.id}`,
          ...hosts.map(([host, reason]) => `  ${host}  ${reason}`),
        ]
      : []),
    ...(automatic.length ? ["Automatic content scripts", ...automatic] : []),
    ...(gestures.length
      ? [
          "Requires a user gesture",
          ...gestures.map(
            ({ host, field, from, operation, to }) =>
              `  ${host}  ${from} → ${operation} → ${to}${field ? `  ${field}` : ""}`,
          ),
        ]
      : []),
  ].join("\n")
}

const json = Flag.Boolean("json").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Emit machine-readable JSON"),
)
const id = Flag.String("id").pipe(
  Flag.withDescription("Reachable resource ID, such as Panel/CopyPage"),
)
const api = Command.make(
  "api",
  {
    symbol: Argument.String("symbol").pipe(Argument.optional),
    json,
  },
  ({ symbol, json }) =>
    report("api", json, async () => {
      const { api } = await import("./discovery.ts")
      return api(Option.getOrUndefined(symbol))
    }),
).pipe(Command.withDescription("List public APIs or describe a single symbol"))

const doctor = Command.make("doctor", { entry, target, json }, ({ entry, target, json }) =>
  Effect.promise(() => import("./doctor.ts")).pipe(
    Effect.flatMap(({ runDoctor }) => runDoctor(resolve(entry), target, json)),
  ),
).pipe(
  Command.withDescription("Check project and browser prerequisites without running the extension"),
)

const explain = Command.make(
  "explain",
  { id: Argument.String("id"), entry, target, json },
  ({ id, entry, target, json }) =>
    report("explain", json, () => projectReport("explain", resolve(entry), id, target)),
).pipe(Command.withDescription("Follow one resource through its implementation and affected tests"))

const inspect = Command.make(
  "inspect",
  { entry, target, id: id.pipe(Flag.optional), json },
  ({ entry, target, id, json }) =>
    json || Option.isSome(id)
      ? report("inspect", json, () =>
          projectReport("inspect", resolve(entry), Option.getOrUndefined(id), target),
        )
      : Effect.gen(function* () {
          const graph = yield* plan(yield* load(entry), target)
          yield* Console.log(describe(graph, dirname(resolve(entry))))
        }).pipe(Effect.mapError(diagnostic)),
).pipe(Command.withDescription("Explain resources and permissions without writing files"))

const check = Command.make(
  "check",
  {
    entry,
    target,
    json,
    changed: Flag.Boolean("changed").pipe(Flag.withDefault(false)),
  },
  ({ entry, target, json, changed }) =>
    report("check", json, () =>
      projectReport("check", resolve(entry), changed ? "changed" : undefined, target),
    ),
).pipe(
  Command.withDescription(
    "Validate the plan and compute affected resources since the last successful check",
  ),
)

const offlineFlags = {
  offline: Flag.Boolean("offline").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Run Chrome or Firefox in a disposable Docker environment with networking disabled",
    ),
  ),
  captureFailures: Flag.Boolean("capture-failures").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Save local screenshots of failed control steps, requires --artifacts"),
  ),
  previousZip: Flag.String("previous-zip").pipe(
    Flag.optional,
    Flag.withDescription("Reviewed previous extension ZIP or folder of pinned ZIPs"),
  ),
  artifacts: Flag.String("artifacts").pipe(
    Flag.optional,
    Flag.withDescription("Export requested screenshots into a fresh local folder"),
  ),
  baselines: Flag.String("baselines").pipe(
    Flag.optional,
    Flag.withDescription("Read PNGs for expectScreenshot comparisons, requires --artifacts"),
  ),
}

function offlineOptions(
  {
    offline,
    artifacts,
    previousZip,
    baselines,
    captureFailures,
  }: {
    readonly captureFailures: boolean
    readonly offline: boolean
    readonly artifacts: Option.Option<string>
    readonly baselines: Option.Option<string>
    readonly previousZip: Option.Option<string>
  },
  target: string,
) {
  const paths = [previousZip, artifacts, baselines].flatMap(Option.toArray)
  if (!offline) {
    if (paths.length || captureFailures)
      throw required("--offline to stage a ZIP or transfer screenshots")
    return
  }
  if (paths.some((path) => !path.trim())) throw required("nonempty input and output paths")
  if (Option.isSome(baselines) && Option.isNone(artifacts))
    throw required("--artifacts with --baselines")
  if (captureFailures && Option.isNone(artifacts))
    throw required("--artifacts with --capture-failures")
  // ZIPs and screenshots belong to installed scenarios, which only Chrome has.
  if (target !== "chrome") {
    if (paths.length || captureFailures)
      throw required("Chrome for --previous-zip, --artifacts, --baselines and --capture-failures")
    return {}
  }
  // A catalog can register an upgrade only where its ZIP is available. Let it see the flag too.
  if (Option.isSome(previousZip)) process.env.LAPEL_PREVIOUS_ZIP = resolve(previousZip.value)
  const zip = process.env.LAPEL_PREVIOUS_ZIP
  return {
    ...(zip && { previousZip: resolve(zip) }),
    ...(captureFailures && { captureFailures }),
    ...(Option.isSome(artifacts) && { artifacts: resolve(artifacts.value) }),
    ...(Option.isSome(baselines) && { baselines: resolve(baselines.value) }),
  }
}

const test = Command.make(
  "test",
  {
    entry,
    target,
    json,
    id: id.pipe(Flag.optional),
    layer: Flag.Literals("layer", testLayers).pipe(Flag.optional),
    ...offlineFlags,
    visual: Flag.Boolean("visual").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run the installed Chrome scenario groups offline"),
    ),
    changed: Flag.Boolean("changed").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Select groups affected since the last successful visual run"),
    ),
  },
  ({ entry, target, json, id: resource, layer: selected, visual, changed, ...isolation }) => {
    const execute = async (signal?: AbortSignal) => {
      const path = resolve(entry)
      const id = Option.getOrUndefined(resource)
      const layer = Option.getOrUndefined(selected)
      const runner = offlineOptions({ ...isolation, offline: isolation.offline || visual }, target)
      if (runner && target !== "chrome") throw required("Chrome for --offline")
      if (visual && (id !== undefined || layer !== undefined))
        throw required("--visual without --id or --layer")
      if (!visual && (changed || !id || !layer))
        throw required("--id and --layer, or --visual with optional --changed")
      if (runner) {
        if (!visual && (!id || layer !== "browser"))
          throw required("--layer browser with --offline")
        if (visual && changed && !runner.baselines && !runner.artifacts) {
          const { unchangedVisual } = await import("./focused.ts")
          const result = unchangedVisual(path)
          if (result) return result
        }
        const { verify } = await import("./verify.ts")
        return verify(path, {
          target,
          base: undefined,
          plan: false,
          runner,
          focus: id ? { kind: "resource", id } : { kind: "visual", changed },
          ...(signal && { signal }),
        })
      }
      if (!id || !layer) throw required("--id and --layer")
      const { runTests } = await import("./tests.ts")
      const { revision, tests, menus, nodes } = await validatedCatalog(path, {
        target,
        dev: layer !== "browser",
      })
      const expected = tests.filter((test) => matchesId(test, id) && test.layer === layer).length
      const receipt = await runTests({
        entry: path,
        target,
        id,
        layer,
        revision,
        tests,
        menus,
        nodes,
      })
      let stale = receipt.stale || receipt.revision !== revision
      try {
        stale ||= sourceRevision(path) !== revision
      } catch {
        // The test already ran. Keep its evidence even if a concurrent edit prevents verification.
        stale = true
      }
      const problem =
        receipt.scenarios?.find((item) => item.status === "failed" && !item.code) ??
        receipt.scenarios?.find((item) => item.status === "failed") ??
        receipt.scenarios?.find((item) => item.status === "blocked")
      return {
        ...receipt,
        target,
        ...(problem?.code
          ? installationIssue(problem.code)
          : problem?.status === "blocked" && {
              code: "LAPEL_NATIVE_UNAVAILABLE",
              ...(target === "safari" && { status: "blocked" }),
              message:
                target === "safari"
                  ? "SafariDriver cannot trigger extension actions."
                  : "Native browser input requires an isolated display.",
              next: {
                chrome: "Run on Linux with Xvfb, xdotool, xclip and Playwright Chromium installed.",
                firefox: firefoxNativeSetup,
                safari: safariNativeSetup,
              }[target],
            }),
        stale,
        ok:
          !stale &&
          receipt.id === id &&
          receipt.layer === layer &&
          receipt.attempted > 0 &&
          receipt.attempted === expected &&
          receipt.failed === 0 &&
          receipt.attempted === receipt.passed,
      }
    }
    return visual || isolation.offline
      ? runnerReport(json, execute, "test")
      : report("test", json, execute)
  },
).pipe(Command.withDescription("Test a resource and layer, or run installed visual scenarios"))

const trace = Command.make(
  "trace",
  {
    entry,
    target,
    json,
    last: Flag.Boolean("last").pipe(Flag.withDefault(false)),
  },
  ({ entry, target, json, last }) =>
    report("trace", json, async () => {
      if (!last) throw required("--last")
      const { lastTrace } = await import("./trace.ts")
      return { ...(await lastTrace(resolve(entry), target)), target }
    }),
).pipe(Command.withDescription("Read the most recent trace from the isolated dev session"))

// BunRuntime exits after interrupting the main fiber. Wait for the adapter's
// shutdown handler before returning control to the caller.
function abortable<T extends object, A, E, R>(
  run: (signal: AbortSignal) => Promise<T>,
  use: (run: () => Promise<T>) => Effect.Effect<A, E, R>,
) {
  const controller = new AbortController()
  let pending: Promise<T> | undefined
  return use(() => {
    pending = run(controller.signal)
    return pending
  }).pipe(
    Effect.onInterrupt(() =>
      Effect.promise(async () => {
        controller.abort()
        await pending?.catch(() => {})
      }),
    ),
  )
}

const runnerReport = (
  json: boolean,
  run: (signal: AbortSignal) => Promise<object>,
  command = "verify",
) => abortable(run, (start) => report(command, json, start))

const verify = Command.make(
  "verify",
  {
    entry,
    target: Flag.Literals("target", targetNames).pipe(
      Flag.optional,
      Flag.withDescription("Select one browser (defaults to Chrome). Incompatible with --all"),
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Verify all declared browser targets sequentially"),
    ),
    json,
    smart: Flag.Boolean("smart").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Choose affected tests against --base (default HEAD), falling back to a full run",
      ),
    ),
    clean: Flag.Boolean("clean").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Select all registered tests for each chosen browser (default with --all)",
      ),
    ),
    changed: Flag.Boolean("changed").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Select tests affected by changes since --base instead of using --clean",
      ),
    ),
    base: Flag.String("base").pipe(
      Flag.optional,
      Flag.withDescription("Local Git ref or commit required with --changed, such as HEAD"),
    ),
    plan: Flag.Boolean("plan").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Show selected tests and coverage gaps without building or running tests",
      ),
    ),
    ...offlineFlags,
    local: Flag.Boolean("local").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run what this machine can and list the rest with a rerun command"),
    ),
    strict: Flag.Boolean("strict").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Fail on every unverified command, entry, action and lifecycle gap"),
    ),
    runner: Flag.String("runner").pipe(
      Flag.optional,
      Flag.withDescription("Absolute path to a trusted local adapter for isolated verification"),
    ),
  },
  ({
    entry,
    target,
    all,
    json,
    clean,
    changed,
    smart,
    base,
    plan,
    local,
    strict,
    runner,
    ...isolation
  }) => {
    const execute = async (signal?: AbortSignal) => {
      const browser = Option.getOrElse(target, () => "chrome" as const)
      if (local && (isolation.offline || Option.isSome(runner)))
        throw required("--local without --offline or --runner")
      const offline = offlineOptions(isolation, browser)
      if (offline && Option.isSome(runner)) throw required("--offline without --runner")
      if (
        (smart && (clean || changed)) ||
        (clean && changed) ||
        (!all && !clean && !changed && !smart && !offline && !local) ||
        (!smart && changed !== Option.isSome(base)) ||
        (Option.isSome(base) && !base.value.trim())
      ) {
        throw required("one of --clean, --changed --base <gitref>, or --smart [--base <gitref>]")
      }
      if (Option.isSome(runner) && !isAbsolute(runner.value))
        throw required("an absolute executable path for --runner")
      const options = {
        smart,
        base: Option.getOrUndefined(base),
        plan,
        ...(Option.isSome(runner) && { runner: runner.value }),
        ...(local && { local }),
        ...(strict && { strict }),
        ...(signal && { signal }),
      }
      if (all) {
        if (Option.isSome(target)) throw required("either --all or --target, never both")
        const { verifyAll } = await import("./verify-all.ts")
        return verifyAll(resolve(entry), { ...options, ...(offline && { runner: offline }) })
      }
      const { verify } = await import("./verify.ts")
      return verify(resolve(entry), {
        ...options,
        target: browser,
        ...(offline && { runner: offline }),
      })
    }
    return Option.isSome(runner) || isolation.offline
      ? runnerReport(json, execute)
      : report("verify", json, execute)
  },
).pipe(
  Command.withDescription(
    "Plan or verify a clean build against all scenarios or changes since a Git base",
  ),
)

const verifyRunner = Command.make("verify-runner", { entry }, ({ entry }) =>
  Effect.gen(function* () {
    const { serve } = yield* Effect.promise(() => import("./verify-runner.ts"))
    const response = yield* Effect.promise(() => serve(resolve(entry)))
    if (!response) process.exitCode = 1
    yield* Console.log(response ?? '{"status":"failed"}')
  }),
).pipe(Command.withDescription("Execute one verification job from stdin on a prepared runner"))

function compileCommand(name: "build" | "zip") {
  return Command.make(name, { ...output, json }, ({ entry, target, outdir, json }) => {
    const dir = resolve(
      dirname(resolve(entry)),
      Option.getOrElse(outdir, () => defaultOutdir(target)),
    )
    if (json) return report(name, json, () => compileReport(name, resolve(entry), target, dir))
    return Effect.gen(function* () {
      const { path } = yield* compile(name, entry, target, dir)
      yield* Console.log(path === undefined ? `Built ${dir}` : `Packaged ${path}`)
    }).pipe(Effect.mapError(diagnostic))
  })
}

const size = Command.make("size", { entry, target, json }, ({ entry, target, json }) =>
  Effect.gen(function* () {
    const temporary = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempDisposableSync(join(tmpdir(), "lapel-size-"))),
      (directory) => Effect.sync(() => directory.remove()),
    )
    const outdir = join(temporary.path, "output")
    if (json)
      return yield* report("size", json, () =>
        compileReport("size", resolve(entry), target, outdir),
      )
    const { files } = yield* measure(entry, target, outdir).pipe(Effect.mapError(diagnostic))
    yield* Console.log(describeSizes(files))
  }).pipe(Effect.scoped),
).pipe(Command.withDescription("Build in a temporary folder and list what each script holds"))

const rounds = (name: "cold" | "warm", count: number, description: string) =>
  Flag.Int(name).pipe(Flag.withDefault(count), Flag.withDescription(description))
const benchmark = Command.make(
  "benchmark",
  {
    entry,
    json,
    scenario: Flag.String("scenario").pipe(
      Flag.optional,
      Flag.withDescription("Measure one scenario from lapel.benchmarks.ts"),
    ),
    cold: rounds("cold", 5, "First opens in a newly started browser. 0 skips them"),
    warm: rounds("warm", 15, "Opens in a running browser. 0 skips them"),
    compare: Flag.String("compare").pipe(
      Flag.optional,
      Flag.withDescription(
        "Built extension folder, ZIP or local Git ref to measure alongside this one",
      ),
    ),
  },
  ({ entry, json, scenario, cold, warm, compare }) =>
    abortable(
      async (signal) => {
        const { runBenchmark } = await import("./benchmark.ts")
        return runBenchmark(resolve(entry), {
          scenario: Option.getOrUndefined(scenario),
          compare: Option.getOrUndefined(compare),
          rounds: { cold, warm },
          json,
          signal,
        })
      },
      (run) =>
        json
          ? report("benchmark", json, run)
          : Effect.tryPromise({ try: run, catch: diagnostic }).pipe(
              Effect.flatMap((result) =>
                Effect.promise(() => import("./benchmark-text.ts")).pipe(
                  Effect.flatMap(({ describeBenchmark }) => {
                    if (!result.ok) process.exitCode = 1
                    return Console.log(describeBenchmark(result))
                  }),
                ),
              ),
            ),
    ),
).pipe(Command.withDescription("Measure how long Chrome pages take to become usable"))

const develop = Command.make(
  "dev",
  {
    entry,
    target,
    json,
    outdir: Flag.String("outdir").pipe(Flag.optional),
    headless: Flag.Boolean("headless").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run the isolated browser without a window"),
    ),
  },
  ({ entry, target, outdir, headless, json }) =>
    Effect.gen(function* () {
      if (target === "safari" && headless)
        return yield* Effect.fail(
          new Diagnostic({
            code: "LAPEL_SAFARI_HEADLESS",
            status: "blocked",
            target,
            phase: "dev",
            message: "SafariDriver requires a visible automation window.",
            next: "Run bun lapel dev --target safari --json without --headless on a prepared Mac.",
          }),
        )
      const { dev } = yield* Effect.promise(() => import("./dev/index.ts"))
      const path = resolve(entry)
      const dir = yield* Effect.try({
        try: () =>
          Option.isSome(outdir)
            ? resolve(dirname(path), outdir.value)
            : json
              ? join(workdir(path, target), "dev")
              : join(dirname(path), defaultOutdir(target)),
        catch: diagnostic,
      })
      yield* dev({ entry: path, outdir: dir, headless, json, target }).pipe(
        Effect.mapError((error) => {
          if (target === "safari" && error.cause instanceof Diagnostic) return error.cause
          if (!json) return error
          return new Diagnostic({
            code: "LAPEL_DEV",
            phase: "dev",
            message: error.message,
            target,
            next: {
              chrome: "Check for an existing session and the isolated Chrome installation.",
              firefox:
                "Check for an existing session and Firefox 153+ on PATH or set LAPEL_FIREFOX_EXECUTABLE_PATH.",
              safari: safariSetup,
            }[target],
          })
        }),
      )
    }).pipe(Effect.mapError(diagnostic)),
).pipe(Command.withDescription("Watch sources and reload a disposable browser profile"))

const cli = Command.make("lapel").pipe(
  Command.withSubcommands([
    create,
    api,
    doctor,
    explain,
    inspect,
    check,
    test,
    trace,
    verify,
    verifyRunner,
    benchmark,
    browsers,
    compileCommand("build").pipe(Command.withDescription("Build an unpacked extension")),
    develop,
    size,
    compileCommand("zip").pipe(Command.withDescription("Build and package a reproducible ZIP")),
  ]),
)

export function run(args: readonly string[]) {
  const json = args.includes("--json")
  const [name] = args
  const reported = ["api", "doctor", "explain", "inspect", "check", "test", "dev", "trace"]
  const command =
    name && [...reported, "verify", "build", "zip", "size", "browsers", "benchmark"].includes(name)
      ? name
      : "lapel"
  const program = Command.runWith(cli, { version, renderErrors: !json })(args)
  const handled = json
    ? program.pipe(
        Effect.provideService(CliOutput.Presenter, { present: () => Effect.void }),
        Effect.provideService(CliConfig.CliConfig, { builtIns: [] }),
        Effect.catchCause((cause) =>
          emit(command, true, { ok: false, ...failure(Cause.squash(cause)) }),
        ),
      )
    : program
  BunRuntime.runMain(handled.pipe(Effect.provide(BunServices.layer)))
}
