import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Console, Data, Effect, Queue, Schema } from "effect"
import { type TargetName, targetLabels } from "../../target.ts"
import { fastCheck, Inspection } from "../check.ts"
import { schemaVersion } from "../protocol.ts"
import { snapshot, sourceRevision } from "../revision.ts"
import { safariTraces } from "../safari/trace.ts"
import { runFixtures, type TestReceipt } from "../tests.ts"
import { inspectionCache } from "../warm.ts"
import { launchBrowser } from "./browser.ts"
import { recovery } from "./channel.ts"
import { fingerprint, Inventory } from "./inputs.ts"
import { candidateFiles, Installation } from "./install.ts"
import { listen, sessionError } from "./ipc.ts"
import { type DevSession, openSession } from "./session.ts"
import { TestWorkers } from "./test-worker.ts"

interface DevOptions {
  readonly entry: string
  readonly target?: TargetName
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

async function compile(
  entry: string,
  outdir: string,
  revision: string,
  target: TargetName,
  nonce: string,
  signal: AbortSignal,
  mode: "build" | "replan",
) {
  const outputs: unknown[] = []
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "build.ts"), entry, outdir, revision, target, mode],
    {
      env: { ...process.env, LAPEL_DEV_TRACE_NONCE: nonce },
      stdout: "ignore",
      stderr: "pipe",
      signal,
      ipc: (message) => outputs.push(message),
    },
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
    !Schema.is(
      Schema.Struct({
        hash: Schema.NullOr(Schema.String),
        inventory: Schema.NullOr(Inventory),
        inspection: Schema.NullOr(Inspection),
      }),
    )(result)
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
    target = "chrome",
    readRevision = sourceRevision,
    headless = false,
    json = false,
  }: DevOptions,
  launch = launchBrowser,
): Effect.Effect<void, DevError> {
  const run = Effect.scoped(
    Effect.gen(function* () {
      const safari =
        target === "safari"
          ? yield* Effect.acquireRelease(
              Effect.try({
                try: safariTraces,
                catch: failure("Cannot start Safari trace listener"),
              }),
              (traces) => Effect.promise(() => traces[Symbol.asyncDispose]()),
            )
          : undefined
      const nonce = safari?.nonce ?? (target === "firefox" ? crypto.randomUUID() : "")
      let observed: string | null = null
      let built: string | null = null
      let loaded: string | null = null
      let inventory: Inventory | null = null
      let graph: Inspection | null = null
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
        inventory = null
        if (retryAt) return
        changing = true
        edits++
        retryAt = Date.now() + delay
        delay = Math.min(delay * 2, 30000)
      }
      const readSource = () => {
        try {
          return readRevision === sourceRevision
            ? snapshot(entry, outdir)
            : { revision: readRevision(entry, outdir), files: null }
        } catch {
          rescan()
          return null
        }
      }
      const revision = () => readSource()?.revision ?? null
      // eslint-disable-next-line prefer-const -- Status requests can arrive before the browser opens.
      let session: DevSession | undefined
      const status = () => {
        const current = revision()
        const accepted = graph?.revision ?? loaded
        return {
          source: current ?? observed,
          built,
          loaded,
          ...(accepted && { accepted }),
          extensionId,
          artifactSha256,
          stale: changing || !!retryAt || !current || current !== accepted || built !== loaded,
          contexts: session?.traces.contexts() ?? [],
        }
      }
      const inspect = inspectionCache(entry, status, () => graph, target)
      const emit = (event: string, error?: DevError) => {
        const diagnostic = error
          ? {
              code: event === "rejected" ? "LAPEL_DEV_REJECTED" : "LAPEL_DEV_BUILD",
              phase: "dev",
              message: error.message,
              next: `bun lapel check --target ${target} --changed --json`,
            }
          : undefined
        return Console.log(
          JSON.stringify({
            schemaVersion,
            command: "dev",
            target,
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
            listen(
              entry,
              async (command) => {
                if (command.type === "status") return status()
                if (command.type === "check") return fastCheck(entry, outdir, graph, status())
                if (command.type === "inspect") return inspect(command.id)
                if (command.type === "trace") return session?.traces.last() ?? null
                if (testing) throw sessionError(target, "BUSY", "Another test is running.")
                const start = edits
                const revision = graph?.revision ?? loaded
                if (
                  !session ||
                  !extensionId ||
                  status().stale ||
                  !loaded ||
                  !revision ||
                  (command.type !== "test" && command.revision !== revision)
                ) {
                  throw sessionError(
                    target,
                    "STALE",
                    "The project is still building or has changed.",
                  )
                }
                const current = () => start === edits && !status().stale
                if (command.type === "test") {
                  if (!graph) return null
                  const accepted = graph
                  testing = workers.run(command, accepted, () => graph === accepted && current())
                } else {
                  const active = session
                  const installed = extensionId
                  const browserRevision = loaded
                  testing = runFixtures(
                    {
                      entry,
                      revision,
                      outdir,
                      id: command.id,
                      layer: command.type,
                      target,
                      ...(graph && { tests: graph.tests }),
                    },
                    (fixture) => active.run(installed, fixture, rebuild ? null : browserRevision),
                  ).then((receipt) => ({ ...receipt, stale: receipt.stale || !current() }))
                }
                try {
                  return await testing
                } finally {
                  testing = undefined
                }
              },
              target,
            ),
          catch: (cause) =>
            failure(`Cannot start a private session. ${recovery(entry, "start", target)}`)(cause),
        }),
        (close) => Effect.sync(close),
      )
      // Poll the same content snapshot that check/test use. This includes imported files
      // outside the entry directory and coalesces edits during a build or browser test.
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
        const next = readSource()
        if (!next) {
          yield* report("failed")(
            failure("Cannot read project sources")("Waiting for a readable snapshot"),
          )
          return null
        }
        const source = next.revision
        observed = source
        const start = edits
        // Compare against the accepted build, never a check baseline or a
        // rejected candidate. A changed plan is itself a reason to rebuild.
        if (
          inventory &&
          graph &&
          next.files &&
          fingerprint(next.files, inventory.tests) === inventory.fingerprint
        ) {
          const previous = graph
          const updated = yield* Effect.tryPromise({
            try: async (signal) => {
              const result = await compile(entry, outdir, source, target, nonce, signal, "replan")
              if (!result) return "rescan" as const
              if ("missingImport" in result) return null
              if (!result.inspection) return "invalid" as const
              const { inspection } = result
              return isDeepStrictEqual(
                { ...previous, revision: source, tests: inspection.tests },
                inspection,
              )
                ? inspection
                : null
            },
            catch: failure("Cannot refresh test plan"),
          }).pipe(Effect.catch(() => Effect.succeed(null)))
          if (updated === "rescan" || edits !== start || revision() !== source) {
            rescan()
            return null
          }
          if (updated === "invalid") {
            yield* report("failed")(
              failure("Cannot refresh the test catalog")("Check lapel.tests.ts and its imports"),
            )
            return null
          }
          if (updated) {
            graph = updated
            session?.traces.clearRuns()
            workers.prime(graph)
            changing = false
            if (json) yield* emit("replanned")
            else yield* Console.log("Updated tests without reloading the extension")
            return null
          }
        }
        inventory = null
        if (json) yield* emit("building")
        const result = yield* Effect.tryPromise({
          try: async (signal) => {
            if (rebuild) {
              await rebuild(signal)
              return { files: candidateFiles(outdir), inspection: null, inventory: null }
            }
            const result = await compile(entry, outdir, source, target, nonce, signal, "build")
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
            const { hash, inspection, inventory } = result
            if (!hash || !inventory) throw new Error("Missing build inventory")
            return { files: candidateFiles(outdir, hash), inspection, inventory }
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
      const browserName = target === "chrome" ? "Chrome for Testing" : targetLabels[target]
      const active = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            openSession(target, headless, first.files.get("manifest.json"), nonce, launch, safari),
          catch: failure(`Cannot start ${browserName}`),
        }),
        (browser) => Effect.promise(() => browser[Symbol.asyncDispose]()),
      )
      session = active

      const serve = Effect.gen(function* () {
        let candidate = first
        while (true) {
          // The event page can announce itself before SafariDriver responds.
          safari?.expectWorker(built)
          const accepted = yield* Effect.tryPromise({
            try: () => installation.load(active.loader, outdir, candidate.files),
            catch: failure(`Cannot load extension in ${browserName}`),
          }).pipe(
            Effect.uninterruptible,
            Effect.catch((error) =>
              target === "safari"
                ? Effect.fail(error)
                : report("rejected")(error).pipe(Effect.as(null)),
            ),
          )
          if (accepted) {
            const { id } = accepted
            artifactSha256 = accepted.artifactSha256
            const reload = extensionId !== null
            extensionId = id
            loaded = built
            graph = candidate.inspection
            inventory = candidate.inventory
            workers.prime(graph)
            yield* Effect.tryPromise({
              try: async () => {
                await active.traces.loaded?.(id)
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
        Effect.promise(async () => {
          await active.closed
        }),
      )
    }),
  )
  return Effect.raceFirst(hangup, run)
}
