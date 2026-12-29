// Build and zip import the project, so --json runs them apart from the machine stream.
import { readFileSync } from "node:fs"
import { Cause, Effect, Exit, Schema } from "effect"
import { PlanError } from "../build/index.ts"
import { compile } from "./archive.ts"
import { TargetName } from "./protocol.ts"
import { digest } from "./revision.ts"
import { watchParent } from "./worker.ts"

const [command, entry, name, outdir] = process.argv.slice(2)
if (process.send && (command === "build" || command === "zip") && entry && outdir) {
  using _parent = watchParent()
  const target = Schema.decodeUnknownSync(TargetName)(name)
  const exit = await Effect.runPromiseExit(compile(command, entry, target, outdir))
  if (Exit.isSuccess(exit)) {
    const { graph, path } = exit.value
    const bytes = path === undefined ? undefined : readFileSync(path)
    process.send({
      ok: true,
      target,
      name: graph.manifest.name,
      version: graph.manifest.version,
      outdir,
      ...(bytes && { path, bytes: bytes.length, sha256: digest(bytes) }),
    })
  } else {
    const cause = Cause.squash(exit.cause)
    // Thrown text can hold project data. Report only declared identifiers.
    const details = cause instanceof PlanError ? cause.details : undefined
    process.send({
      ok: false,
      target,
      code: details?.code ?? "LAPEL_BUILD",
      phase: "build",
      ...(details?.field && { field: details.field }),
      ...(details?.resource && { resource: details.resource }),
      message: `The ${command} command did not complete.`,
      next: `Run bun lapel ${command} --target ${target} without --json to see the error.`,
    })
  }
}
