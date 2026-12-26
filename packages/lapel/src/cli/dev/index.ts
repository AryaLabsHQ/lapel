import { join } from "node:path"
import { Console, Data, Effect, Queue, Schema } from "effect"
import { fastCheck, Inspection } from "../check.ts"
import { schemaVersion } from "../protocol.ts"
import { sourceRevision } from "../revision.ts"
import { runChrome, type TestReceipt } from "../tests.ts"
import { collectTraces } from "../trace.ts"
import { inspectionCache } from "../warm.ts"
import { launchBrowser } from "./browser.ts"
import { recovery } from "./channel.ts"
import { candidateFiles, Installation } from "./install.ts"
import { listen, sessionError } from "./ipc.ts"
import { TestWorkers } from "./test-worker.ts"

interface DevOptions {
  readonly entry: string
  readonly outdir: string
  readonly headless?: boolean
  readonly json?: boolean
  readonly readRevision?: typeof sourceRevision
  readonly rebuild?: (signal: AbortSignal) => Promise<void>
}

export class DevError extends Data.TaggedError("DevError")<{
  readonly message: string
  readonly cause: unknown
}> {}

const failure = (message: string) => (cause: unknown) => new DevError({ message, cause })

async function compile(entry: string, outdir: string, revision: string, signal: AbortSignal) {
  const outputs: unknown[] = []
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "build.ts"), entry, outdir, revision],
    { stdout: "ignore", stderr: "pipe", signal, ipc: (message) => outputs.push(message) },
  )
  const [status, errors] = await Promise.all([child.exited, new Response(child.stderr).text()])
  const [result] = outputs
  if (status !== 0) {
    const message = errors.trim() || `Build exited with status ${status}`
    if (outputs.length === 1 && result === "missing-import") return { missingImport: message }
    throw new Error(message)
  }
  if (outputs.length === 1 && result === "rescan") return null
  if (
    outputs.length !== 1 ||
    !Schema.is(Schema.Struct({ hash: Schema.String, inspection: Schema.NullOr(Inspection) }))(
      result,
    )
  )
    throw new Error("Missing build inventory")
  return result
}

export { launchBrowser }

// Register before the IPC directory exists. Playwright only begins handling
// terminal hangup once the first build succeeds and a browser starts.
const hangup = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void)
  process.on("SIGHUP", stop)
  return Effect.sync(() => {
    process.off("SIGHUP", stop)
  })
})

export function dev(
  {
    entry,
    outdir,
    rebuild,
    readRevision = sourceRevision,
    headless = false,
    json = false,
  }: DevOptions,
  launch = launchBrowser,
): Effect.Effect<void, DevError> {
  const run = Effect.scoped(
    Effect.gen(function* () {
      let observed: string | null = null
      let built: string | null = null
      let loaded: string | null = null
      let extensionId: string | null = null
      let artifactSha256: string | null = null
      let changing = true
      let testing: Promise<TestReceipt | null> | undefined
      const workers = yield* Effect.acquireRelease(
        Effect.sync(() => new TestWorkers(entry, outdir)),
        (workers) => Effect.promise(() => workers.close()),
      )
      let edits = 0
      // A save can invalidate any scan, including the one after a test. Latch
      // uncertainty through the next reload, even if the same digest returns.
      let retriedImport: string | null = null
      let retryAt = 0
      let delay = 250
      const rescan = () => {
        if (retryAt) return
        changing = true
        edits++
        retryAt = Date.now() + delay
        delay = Math.min(delay * 2, 30000)
      }
      const revision = () => {
        try {
          return readRevision(entry, outdir)
        } catch {
          rescan()
          return null
        }
      }
      let context: Awaited<ReturnType<typeof launch>> | undefined
      let traces: Awaited<ReturnType<typeof collectTraces>> | undefined
      const status = () => {
        const current = revision()
        return {
          source: current ?? observed,
          built,
          loaded,
          extensionId,
          artifactSha256,
          stale: changing || !!retryAt || !current || current !== loaded || built !== loaded,
          contexts: traces?.contexts() ?? [],
        }
      }
      let graph: Inspection | null = null
      const inspect = inspectionCache(entry, status, () => graph)
      const emit = (event: string, error?: DevError) => {
        const diagnostic = error
          ? {
              code: event === "rejected" ? "LAPEL_DEV_REJECTED" : "LAPEL_DEV_BUILD",
              phase: "dev",
              message: error.message,
              next: "bun lapel check --changed --json",
            }
          : undefined
        return Console.log(
          JSON.stringify({
            schemaVersion,
            command: "dev",
            event,
            ok: !error,
            ...status(),
            diagnostic,
          }),
        )
      }
      const report = (event: string) => (error: DevError) =>
        json ? emit(event, error) : Console.error(`${error.message}: ${String(error.cause)}`)

      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            listen(entry, async (command) => {
              if (command.type === "status") return status()
              if (command.type === "check") return fastCheck(entry, outdir, graph, status())
              if (command.type === "inspect") return inspect(command.id)
              if (command.type === "trace") return traces?.last() ?? null
              if (testing) throw sessionError("BUSY", "Another test is running.")
              const start = edits
              if (
                !context ||
                !extensionId ||
                status().stale ||
                !loaded ||
                (command.type === "chrome" && command.revision !== loaded)
              ) {
                throw sessionError("STALE", "The project is still building or has changed.")
              }
              const current = () => start === edits && !status().stale
              if (command.type === "test") {
                if (!graph) return null
                const accepted = graph
                testing = workers.run(
                  command,
                  accepted,
                  () => graph === accepted && loaded === accepted.revision && current(),
                )
              } else {
                testing = runChrome({
                  entry,
                  context,
                  extensionId,
                  revision: loaded,
                  id: command.id,
                  dev: !rebuild,
                }).then((receipt) => ({ ...receipt, stale: receipt.stale || !current() }))
              }
              try {
                return await testing
              } finally {
                testing = undefined
              }
            }),
          catch: (cause) =>
            failure(`Cannot start a private session. ${recovery(entry, "start")}`)(cause),
        }),
        (close) => Effect.sync(close),
      )
      // Poll the same content snapshot that check/test use. This includes imported files
      // outside the entry directory and coalesces edits during a build or Chrome test.
      const changes = yield* Queue.sliding<void>(1)
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          setInterval(() => {
            const current = revision()
            if (current === null) return
            if (current === observed) {
              if (!retryAt || Date.now() < retryAt) return
            } else {
              delay = 250
              retriedImport = null
            }
            observed = current
            retryAt = 0
            changing = true
            edits++
            Queue.offerUnsafe(changes, undefined)
          }, 250),
        ),
        (timer) => Effect.sync(() => clearInterval(timer)),
      )

      const build = Effect.gen(function* () {
        changing = true
        if (testing) yield* Effect.promise(() => Promise.resolve(testing).catch(() => undefined))
        yield* Effect.promise(() => workers.close())
        const source = revision()
        if (source === null) {
          yield* report("failed")(
            failure("Cannot read project sources")("Waiting for a readable snapshot"),
          )
          return null
        }
        observed = source
        const start = edits
        if (json) yield* emit("building")
        const result = yield* Effect.tryPromise({
          try: async (signal) => {
            if (rebuild) {
              await rebuild(signal)
              return { files: candidateFiles(outdir), inspection: null }
            }
            const result = await compile(entry, outdir, source, signal)
            if (result === null) {
              rescan()
              throw new Error("Cannot verify build inputs")
            }
            if (edits !== start) throw new Error("Sources changed during build")
            // A file can disappear and return between polls. Retry compilation
            // once for this digest, never a test or an installation.
            if ("missingImport" in result) {
              if (retriedImport !== source) {
                retriedImport = source
                rescan()
              }
              throw new Error(result.missingImport)
            }
            retriedImport = null
            const { hash, inspection } = result
            return { files: candidateFiles(outdir, hash), inspection }
          },
          catch: failure("Build failed"),
        }).pipe(Effect.catch((error) => report("failed")(error).pipe(Effect.as(null))))
        if (result) built = source
        return result
      })
      const nextBuild = Effect.gen(function* () {
        while (true) {
          yield* Queue.take(changes)
          const files = yield* build
          if (files) return files
        }
      })
      const first = (yield* build) ?? (yield* nextBuild)

      const installation = yield* Effect.acquireRelease(
        Effect.sync(() => new Installation()),
        (installation) => Effect.sync(() => installation.close()),
      )
      context = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => launch(headless),
          catch: failure("Cannot start Chrome for Testing"),
        }),
        (context) => Effect.promise(() => context.close()),
      )
      const browserContext = context
      const session = yield* Effect.tryPromise({
        try: async () => {
          const browser = browserContext.browser()
          if (!browser) throw new Error("Chrome closed during launch")
          traces = await collectTraces(browserContext)
          return browser.newBrowserCDPSession()
        },
        catch: failure("Cannot connect to Chrome for Testing"),
      })

      const serve = Effect.gen(function* () {
        let candidate = first
        while (true) {
          const accepted = yield* Effect.tryPromise({
            try: () => installation.load(session, outdir, candidate.files),
            catch: failure("Cannot load extension in Chrome"),
          }).pipe(
            Effect.uninterruptible,
            Effect.catch((error) => report("rejected")(error).pipe(Effect.as(null))),
          )
          if (accepted) {
            const { id } = accepted
            artifactSha256 = accepted.artifactSha256
            const reload = extensionId !== null
            extensionId = id
            loaded = built
            graph = candidate.inspection
            workers.prime(graph)
            yield* Effect.tryPromise({
              try: async () => {
                await traces?.loaded(id)
              },
              catch: failure("Cannot observe extension contexts"),
            })
            changing = false
            if (json) yield* emit(reload ? "reloaded" : "loaded")
            else
              yield* Console.log(`${reload ? "Reloaded" : "Loaded"} extension ${id} from ${outdir}`)
            if (!retryAt) delay = 250
          }
          candidate = yield* nextBuild
        }
      })
      yield* Effect.raceFirst(
        serve,
        Effect.promise(() => browserContext.waitForEvent("close", { timeout: 0 })),
      )
    }),
  )
  return Effect.raceFirst(hangup, run)
}
