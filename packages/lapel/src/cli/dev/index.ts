import { existsSync, realpathSync, watch } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import { Cause, Console, Data, Effect, Queue } from "effect"
import { chromium } from "playwright"

interface DevOptions {
  readonly entry: string
  readonly outdir: string
  readonly headless?: boolean
  readonly rebuild: (signal: AbortSignal) => Promise<void>
}

export class DevError extends Data.TaggedError("DevError")<{
  readonly message: string
  readonly cause: unknown
}> {}

const failure = (message: string) => (cause: unknown) =>
  new DevError({ message: `${message}: ${String(cause)}`, cause })

function ignored(name: string) {
  return (
    name === "node_modules" ||
    name === ".git" ||
    name === ".lapel" ||
    name.startsWith(".lapel-stage-") ||
    name.startsWith(".lapel-previous-")
  )
}

function watchSources(entryDir: string, outdir: string, changes: Queue.Queue<void, DevError>) {
  const root = realpathSync(entryDir)
  // Output parents can be aliases or not exist yet. Never follow the final output symlink.
  let parent = dirname(outdir)
  while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent)
  const output = resolve(realpathSync(parent), relative(parent, outdir))
  let timer: ReturnType<typeof setTimeout> | undefined
  const watcher = watch(root, { recursive: true }, (_, file) => {
    if (file) {
      const path = resolve(root, file)
      // Ignore the output tree and creation of missing parent directories.
      if (path === output || path.startsWith(output + sep) || output.startsWith(path + sep)) return
      // A build swaps directories alongside the destination, even for a custom outdir.
      if (file.split(sep).some(ignored)) return
    }
    clearTimeout(timer)
    timer = setTimeout(() => Queue.offerUnsafe(changes, undefined), 100)
  })
  watcher.on("error", (cause) => {
    Queue.failCauseUnsafe(changes, Cause.fail(failure(`Cannot watch ${root}`)(cause)))
  })
  return () => {
    watcher.close()
    clearTimeout(timer)
  }
}

// An empty directory argument tells Playwright to create and remove its own profile.
// Extension debugging is available only over its private pipe. Effect owns SIGINT and SIGTERM.
export function launchBrowser(headless: boolean) {
  // Isolated Linux CI containers may lack the user namespaces Chrome requires.
  const unsandboxedTest =
    headless && process.platform === "linux" && process.env.LAPEL_TEST_NO_SANDBOX === "1"
  return chromium.launchPersistentContext("", {
    channel: "chromium",
    chromiumSandbox: !unsandboxedTest,
    headless,
    args: ["--enable-unsafe-extension-debugging"],
    ignoreDefaultArgs: ["--disable-extensions"],
    handleSIGINT: false,
    handleSIGTERM: false,
  })
}

export function dev(
  { entry, outdir, rebuild, headless = false }: DevOptions,
  launch = launchBrowser,
): Effect.Effect<void, DevError> {
  return Effect.scoped(
    Effect.gen(function* () {
      // Keep at most one follow-up build, including edits during startup or a slow build.
      const changes = yield* Queue.sliding<void, DevError>(1)
      const root = dirname(entry)
      yield* Effect.acquireRelease(
        Effect.try({
          try: () => watchSources(root, outdir, changes),
          catch: failure(`Cannot watch ${root}`),
        }),
        (stop) => Effect.sync(stop),
      )

      const build = Effect.tryPromise({ try: rebuild, catch: failure("Build failed") }).pipe(
        Effect.tapError((error) => Console.error(error.message)),
        Effect.isSuccess,
      )
      while (!(yield* build)) yield* Queue.take(changes)

      const context = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => launch(headless),
          catch: failure("Cannot start Chrome for Testing"),
        }),
        (context) => Effect.promise(() => context.close()),
      )
      const session = yield* Effect.tryPromise({
        try: async () => {
          const browser = context.browser()
          if (!browser) throw new Error("Chrome closed during launch")
          return browser.newBrowserCDPSession()
        },
        catch: failure("Cannot connect to Chrome for Testing"),
      })

      // Loading the same path replaces the extension without uninstalling it or clearing storage.
      const load = Effect.tryPromise({
        try: () => session.send("Extensions.loadUnpacked", { path: outdir }),
        catch: failure(`Cannot load extension from ${outdir}`),
      })
      const serve = Effect.gen(function* () {
        let installed = false
        while (true) {
          yield* Effect.matchEffect(load, {
            onFailure: (error) => Console.error(error.message),
            onSuccess: ({ id }) => {
              const action = installed ? "Reloaded" : "Loaded"
              installed = true
              return Console.log(`${action} extension ${id} from ${outdir}`)
            },
          })
          do {
            yield* Queue.take(changes)
          } while (!(yield* build))
        }
      })
      yield* Effect.raceFirst(
        serve,
        Effect.promise(() => context.waitForEvent("close", { timeout: 0 })),
      )
    }),
  )
}
