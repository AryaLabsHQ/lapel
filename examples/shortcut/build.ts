import { Effect } from "effect"
import { build } from "lapel/build"
import extension from "./extension.ts"

await Effect.runPromise(build(extension, { outdir: `${import.meta.dir}/dist` }))
