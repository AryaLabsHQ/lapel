// Imported in a fresh process for each revision, so Bun cannot reuse an earlier project graph.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { build } from "../../build/index.ts"
import { inspect } from "../discovery.ts"
import { load } from "../load.ts"
import { Diagnostic } from "../protocol.ts"
import { assertInputs, digest, snapshot } from "../revision.ts"
import { testRefs } from "../tests.ts"
import { watchParent } from "../worker.ts"

using _parent = watchParent()
const [entry, outdir, devRevision] = process.argv.slice(2)
if (!entry || !outdir || !devRevision) throw new Error("Missing development build arguments")
await Effect.runPromise(
  Effect.gen(function* () {
    const extension = yield* load(entry)
    const [graph, tests] = yield* Effect.all(
      [
        build(extension, {
          outdir,
          publicDir: join(dirname(entry), "public"),
          devRevision,
        }),
        Effect.promise(() => testRefs(entry).catch(() => null)),
      ],
      { concurrency: 2 },
    )
    try {
      const source = snapshot(entry, outdir)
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
    process.send?.({ hash: digest(readFileSync(join(outdir, ".lapel"))), inspection })
  }),
)
