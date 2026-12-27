// Imported in a fresh process for each revision, so Bun cannot reuse an earlier project graph.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { build, plan } from "../../build/index.ts"
import { BrowserInputs } from "../../build/inputs.ts"
import { isTargetName } from "../../target.ts"
import { inspect } from "../discovery.ts"
import { load } from "../load.ts"
import { Diagnostic } from "../protocol.ts"
import { assertInputs, digest, snapshot } from "../revision.ts"
import { testRefs } from "../tests.ts"
import { watchParent } from "../worker.ts"
import { inventory } from "./inputs.ts"

function missingImport(cause: unknown) {
  return cause instanceof ResolveMessage && cause.code === "ERR_MODULE_NOT_FOUND"
}

using _parent = watchParent()
const [entry, outdir, devRevision, target, mode] = process.argv.slice(2)
const devTraceNonce = process.env.LAPEL_DEV_TRACE_NONCE
delete process.env.LAPEL_DEV_TRACE_NONCE
if (!entry || !outdir || !devRevision || !isTargetName(target))
  throw new Error("Missing development build arguments")
await Effect.runPromise(
  Effect.gen(function* () {
    const extension = yield* load(entry)
    const browser = new Set<string>()
    const replan = mode === "replan"
    const [graph, tests] = yield* Effect.all(
      [
        replan
          ? plan(extension, target)
          : build(extension, {
              outdir,
              publicDir: join(dirname(entry), "public"),
              devRevision,
              target,
              ...(devTraceNonce && { devTraceNonce }),
            }).pipe(Effect.provideService(BrowserInputs, browser)),
        Effect.promise(() => testRefs(entry).catch(() => null)),
      ],
      { concurrency: 2 },
    )
    let source: ReturnType<typeof snapshot>
    try {
      source = snapshot(entry, outdir)
      if (source.revision !== devRevision) {
        process.send?.("rescan")
        return
      }
      assertInputs(entry, graph, outdir, source.files)
    } catch (cause) {
      // A permanently untracked entry is a plan error, not a transient file race.
      if (cause instanceof Diagnostic) throw cause
      process.send?.("rescan")
      return
    }
    // A broken optional test catalog should still let the author load the extension.
    const inspection = tests
      ? { ...inspect(graph, entry, tests), ok: true, revision: devRevision }
      : null
    process.send?.({
      hash: replan ? null : digest(readFileSync(join(outdir, ".lapel"))),
      inventory: replan ? null : inventory(entry, source, browser),
      inspection,
    })
  }).pipe(
    Effect.tapError(({ cause }) =>
      Effect.sync(() => {
        // Bun wraps bundler resolution failures, but reports entry imports directly.
        if (
          missingImport(cause) ||
          (cause instanceof AggregateError && cause.errors.some(missingImport))
        ) {
          process.send?.("missing-import")
        }
      }),
    ),
  ),
)
