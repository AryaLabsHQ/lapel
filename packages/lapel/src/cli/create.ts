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
import { Argument, CliError, Command, Flag } from "effect/cli"
import framework from "../../package.json" with { type: "json" }
import { targetNames } from "../target.ts"
import { defaultOutdir } from "./cache.ts"

const templates = ["minimal", "popup", "complete"] as const
type Template = (typeof templates)[number]

function copyStarter(project: string, template: Template) {
  const starter = join(import.meta.dir, "starter")
  for (const file of ["css.d.ts", "tsconfig.json"]) {
    copyFileSync(join(starter, file), join(project, file))
  }

  const source = template === "minimal" ? starter : join(starter, "tempo")
  const files = ["extension.ts", "resources.ts"]
  if (template === "minimal") files.push("page.ts")
  else files.push("popup.ts", "popup.css", "worker.ts")
  if (template === "complete") {
    files.push("readers.ts", "overlay.ts", "overlay.css", "fixture.ts", "pace-case.ts")
  }
  if (template === "popup") {
    writeFileSync(join(project, "readers.ts"), "export const readers = [] as const\n")
  }
  for (const file of files) copyFileSync(join(source, file), join(project, file))
  const scenario = template === "popup" ? "pace-case.ts" : "scenario.ts"
  copyFileSync(join(source, scenario), join(project, "lapel.tests.ts"))
}

function scaffold(directory: string, template: Template) {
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
    name: template === "minimal" ? "page-outline" : "tempo",
    private: true,
    type: "module",
    scripts: { typecheck: "tsc --noEmit" },
    dependencies: {
      effect: framework.devDependencies.effect,
      ...(template !== "minimal" && {
        "@ui-sdk/core": framework.devDependencies["@ui-sdk/core"],
        "@ui-sdk/web": framework.devDependencies["@ui-sdk/web"],
      }),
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
  copyStarter(project, template)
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
  {
    directory: Argument.String("directory"),
    template: Flag.Literals("template", templates).pipe(
      Flag.withDefault("minimal"),
      Flag.withDescription("Choose a starter, defaults to minimal"),
    ),
  },
  ({ directory, template }) =>
    Effect.gen(function* () {
      const root = yield* Effect.try({
        try: () => scaffold(directory, template),
        catch: (cause) => new CliError.UserError({ cause }),
      })
      yield* Console.log(
        `Created ${root}\nRun bun install in that directory, then bun lapel build.`,
      )
    }),
).pipe(Command.withDescription("Create an extension with this version of Lapel"))
