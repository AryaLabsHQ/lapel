import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, Schema } from "effect"
import { Argument, CliError, Command, Flag } from "effect/cli"
import { version } from "../../package.json" with { type: "json" }
import { BuildError, build, type Plan, plan } from "../build/index.ts"
import * as Extension from "../extension.ts"
import { archive } from "./archive.ts"
import { create } from "./create.ts"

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

const isDefinition = Schema.is(
  Schema.Struct({
    id: Schema.String,
    source: Schema.optionalKey(Schema.String),
    metadata: Schema.Struct({ name: Schema.String, version: Schema.String }),
    roots: Schema.declare((value): value is Extension.Definition["roots"] =>
      Effect.isEffect(value),
    ),
  }),
)

function diagnostic(cause: unknown) {
  if (cause instanceof CliError.UserError) return cause
  if (cause instanceof BuildError && cause.cause instanceof AggregateError) {
    return new CliError.UserError({ cause, userMessage: cause.cause.errors.join("\n") })
  }
  return new CliError.UserError({ cause })
}

function load(path: string) {
  return Effect.tryPromise({
    try: async () => {
      const url = pathToFileURL(resolve(path)).href
      const { default: extension } = await import(url)
      if (!isDefinition(extension)) throw new Error("Expected a default export from Extension.make")
      return extension.source === undefined ? Extension.at(extension, url) : extension
    },
    catch: (cause) =>
      new CliError.UserError({ cause, userMessage: `Cannot load ${path}. ${cause}` }),
  })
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

const inspect = Command.make(
  "inspect",
  {
    entry,
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print the full plan as JSON"),
    ),
  },
  ({ entry, json }) =>
    Effect.gen(function* () {
      const graph = yield* plan(yield* load(entry))
      yield* Console.log(json ? JSON.stringify(graph, null, 2) : describe(graph))
    }).pipe(Effect.mapError(diagnostic)),
).pipe(Command.withDescription("Explain resources and permissions without writing files"))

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
    ...output,
    headless: Flag.Boolean("headless").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run Chrome without a window"),
    ),
  },
  ({ entry, outdir, headless }) =>
    Effect.gen(function* () {
      const { dev } = yield* Effect.promise(() => import("./dev/index.ts"))
      const path = resolve(entry)
      const dir = resolve(dirname(path), outdir)
      yield* dev({
        entry: path,
        outdir: dir,
        headless,
        async rebuild(signal: AbortSignal) {
          const child = Bun.spawn(
            [process.execPath, join(import.meta.dir, "lapel.ts"), "build", path, "--outdir", dir],
            {
              stdout: "ignore",
              stderr: "pipe",
              signal,
            },
          )
          const [status, errors] = await Promise.all([
            child.exited,
            new Response(child.stderr).text(),
          ])
          if (status !== 0) throw new Error(errors.trim() || `Build exited with status ${status}`)
        },
      })
    }).pipe(Effect.mapError(diagnostic)),
).pipe(Command.withDescription("Watch sources and reload a disposable Chrome profile"))

const cli = Command.make("lapel").pipe(
  Command.withSubcommands([
    create,
    inspect,
    compile("build").pipe(Command.withDescription("Build an unpacked Chrome extension")),
    develop,
    compile("zip").pipe(Command.withDescription("Build and package a reproducible ZIP")),
  ]),
)

export function run(args: readonly string[]) {
  const program = Command.runWith(cli, { version })(args)
  BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
}
