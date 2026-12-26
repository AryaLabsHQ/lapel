import { Effect } from "effect"
import { Extension } from "lapel"
import { build } from "lapel/build"
import extension from "./extension.ts"

const project = Extension.at(extension, new URL("./extension.ts", import.meta.url).href)
await Effect.runPromise(build(project, { outdir: `${import.meta.dir}/dist` }))
