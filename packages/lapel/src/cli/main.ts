import { dirname, join, resolve } from "node:path"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Option } from "effect"
import { Argument, CliConfig, CliError, CliOutput, Command, Flag } from "effect/cli"
import { version } from "../../package.json" with { type: "json" }
import { BuildError, build, type Plan, plan } from "../build/index.ts"
import { archive } from "./archive.ts"
import { workdir } from "./cache.ts"
import { create } from "./create.ts"
import { load } from "./load.ts"
import { Diagnostic } from "./protocol.ts"
import { emit, failure, projectReport, report, required, validatedCatalog } from "./report.ts"
import { sourceRevision } from "./revision.ts"

const entry = Argument.String("entry").pipe(
  Argument.withDefault("extension.ts"),
  Argument.withDescription("Extension definition, defaults to extension.ts"),
)
const output = {
  entry,
  outdir: Flag.String("outdir").pipe(
    Flag.withDefault("dist"),
    Flag.withDescription("Output directory relative to the entry module"),
  ),
}

function diagnostic(cause: unknown) {
  if (cause instanceof CliError.UserError) return cause
  if (cause instanceof BuildError && cause.cause instanceof AggregateError) {
    return new CliError.UserError({ cause, userMessage: cause.cause.errors.join("\n") })
  }
  return new CliError.UserError({ cause })
}

function describe(graph: Plan) {
  return [
    `${graph.manifest.name} ${graph.manifest.version}`,
    ...graph.resources.map(({ type, id }) => `  ${type}  ${id}`),
    "Permissions",
    ...Object.entries(graph.permissions).flatMap(([name, reasons]) =>
      reasons.map((reason) => `  ${name}  ${reason}`),
    ),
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

const inspect = Command.make(
  "inspect",
  { entry, id: id.pipe(Flag.optional), json },
  ({ entry, id, json }) =>
    json || Option.isSome(id)
      ? report("inspect", json, () =>
          projectReport("inspect", resolve(entry), Option.getOrUndefined(id)),
        )
      : Effect.gen(function* () {
          const graph = yield* plan(yield* load(entry))
          yield* Console.log(describe(graph))
        }).pipe(Effect.mapError(diagnostic)),
).pipe(Command.withDescription("Explain resources and permissions without writing files"))

const check = Command.make(
  "check",
  {
    entry,
    json,
    changed: Flag.Boolean("changed").pipe(Flag.withDefault(false)),
  },
  ({ entry, json, changed }) =>
    report("check", json, () =>
      projectReport("check", resolve(entry), changed ? "changed" : undefined),
    ),
).pipe(
  Command.withDescription(
    "Validate the plan and compute affected resources since the last successful check",
  ),
)

const test = Command.make(
  "test",
  {
    entry,
    json,
    id,
    layer: Flag.Literals("layer", ["story", "scene", "play", "chrome"]),
  },
  ({ entry, json, id, layer }) =>
    report("test", json, async () => {
      const { runTests } = await import("./tests.ts")
      const path = resolve(entry)
      const { revision, tests } = await validatedCatalog(path, { dev: true })
      const expected = tests.filter((test) => test.id === id && test.layer === layer).length
      const receipt = await runTests({ entry: path, id, layer, revision })
      let stale = receipt.stale || receipt.revision !== revision
      try {
        stale ||= sourceRevision(path) !== revision
      } catch {
        // The test already ran. Keep its evidence even if a concurrent edit prevents verification.
        stale = true
      }
      return {
        ...receipt,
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
    }),
).pipe(Command.withDescription("Run tests registered for one resource and one layer"))

const trace = Command.make(
  "trace",
  {
    entry,
    json,
    last: Flag.Boolean("last").pipe(Flag.withDefault(false)),
  },
  ({ entry, json, last }) =>
    report("trace", json, async () => {
      if (!last) throw required("--last")
      const { lastTrace } = await import("./trace.ts")
      return lastTrace(resolve(entry))
    }),
).pipe(Command.withDescription("Read the most recent trace from the isolated dev session"))

const verify = Command.make(
  "verify",
  {
    entry,
    json,
    clean: Flag.Boolean("clean").pipe(Flag.withDefault(false)),
  },
  ({ entry, json, clean }) =>
    report("verify", json, async () => {
      if (!clean) throw required("--clean")
      const { verify } = await import("./verify.ts")
      return verify(resolve(entry))
    }),
).pipe(Command.withDescription("Independently verify the extension from a clean build"))

function compile(name: "build" | "zip") {
  return Command.make(name, output, ({ entry, outdir }) =>
    Effect.gen(function* () {
      const root = dirname(resolve(entry))
      const dir = resolve(root, outdir)
      const extension = yield* load(entry)
      yield* build(extension, { outdir: dir, publicDir: join(root, "public") })
      if (name === "zip") {
        const path = yield* Effect.try({
          try: () => archive(dir),
          catch: diagnostic,
        })
        yield* Console.log(`Packaged ${path}`)
      } else {
        yield* Console.log(`Built ${dir}`)
      }
    }).pipe(Effect.mapError(diagnostic)),
  )
}

const develop = Command.make(
  "dev",
  {
    entry,
    json,
    outdir: Flag.String("outdir").pipe(Flag.optional),
    headless: Flag.Boolean("headless").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run Chrome without a window"),
    ),
  },
  ({ entry, outdir, headless, json }) =>
    Effect.gen(function* () {
      const { dev } = yield* Effect.promise(() => import("./dev/index.ts"))
      const path = resolve(entry)
      const dir = yield* Effect.try({
        try: () =>
          Option.isSome(outdir)
            ? resolve(dirname(path), outdir.value)
            : json
              ? join(workdir(path), "dev")
              : join(dirname(path), "dist"),
        catch: diagnostic,
      })
      yield* dev({ entry: path, outdir: dir, headless, json }).pipe(
        Effect.mapError((error) =>
          json
            ? new Diagnostic({
                code: "LAPEL_DEV",
                phase: "dev",
                message: error.message,
                next: "Check for an existing session and the isolated Chrome installation.",
              })
            : error,
        ),
      )
    }).pipe(Effect.mapError(diagnostic)),
).pipe(Command.withDescription("Watch sources and reload a disposable Chrome profile"))

const cli = Command.make("lapel").pipe(
  Command.withSubcommands([
    create,
    api,
    inspect,
    check,
    test,
    trace,
    verify,
    compile("build").pipe(Command.withDescription("Build an unpacked Chrome extension")),
    develop,
    compile("zip").pipe(Command.withDescription("Build and package a reproducible ZIP")),
  ]),
)

export function run(args: readonly string[]) {
  const json = args.includes("--json")
  const [name] = args
  const command =
    name && ["api", "inspect", "check", "test", "dev", "trace", "verify"].includes(name)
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
