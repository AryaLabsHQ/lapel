import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { Console, Effect } from "effect"
import { Argument, CliError, Command } from "effect/cli"
import framework from "../../package.json" with { type: "json" }
import { targetNames } from "../target.ts"
import { defaultOutdir } from "./cache.ts"

function scaffold(directory: string) {
  const root = resolve(directory)
  const current = lstatSync(root, { throwIfNoEntry: false })
  if (current && (!current.isDirectory() || readdirSync(root).length > 0)) {
    throw new Error(`Choose a new or empty directory. Refusing to replace ${root}`)
  }
  const parent = dirname(root)
  mkdirSync(parent, { recursive: true })
  const destination = join(realpathSync(parent), basename(root))
  const frameworkDir = realpathSync(join(import.meta.dir, "../.."))
  // Only a source checkout is a stable file dependency. bunx can discard its install.
  const workspace = resolve(frameworkDir, "../..")
  const checkout =
    frameworkDir === join(workspace, "packages", "lapel") && existsSync(join(workspace, "bun.lock"))
  using stage = mkdtempDisposableSync(join(parent, ".lapel-create-"))
  const project = join(stage.path, "project")
  mkdirSync(project)
  const pkg = {
    name: "page-outline",
    private: true,
    type: "module",
    scripts: { typecheck: "tsc --noEmit" },
    dependencies: {
      effect: framework.devDependencies.effect,
      [framework.name]: checkout
        ? `file:${relative(destination, frameworkDir)}`
        : framework.version,
    },
    devDependencies: {
      "@types/bun": "1.5.0",
      typescript: "7.1.2",
    },
  }
  writeFileSync(join(project, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`)
  writeFileSync(
    join(project, ".gitignore"),
    [
      ...targetNames.map((target) => `${defaultOutdir(target)}/`),
      ".lapel/",
      "*.zip",
      "node_modules/",
      "",
    ].join("\n"),
  )
  for (const file of ["css.d.ts", "extension.ts", "page.ts", "resources.ts", "tsconfig.json"]) {
    copyFileSync(join(import.meta.dir, "starter", file), join(project, file))
  }
  copyFileSync(join(import.meta.dir, "starter/scenario.ts"), join(project, "lapel.tests.ts"))
  if (current) {
    // Preserve the caller's working directory when creating a project in ".".
    for (const file of readdirSync(project)) {
      copyFileSync(join(project, file), join(root, file), constants.COPYFILE_EXCL)
    }
  } else {
    renameSync(project, root)
  }
  return root
}

export const create = Command.make(
  "create",
  { directory: Argument.String("directory") },
  ({ directory }) =>
    Effect.gen(function* () {
      const root = yield* Effect.try({
        try: () => scaffold(directory),
        catch: (cause) => new CliError.UserError({ cause }),
      })
      yield* Console.log(
        `Created ${root}\nRun bun install in that directory, then bun lapel build.`,
      )
    }),
).pipe(Command.withDescription("Create a shortcut extension with this version of Lapel"))
