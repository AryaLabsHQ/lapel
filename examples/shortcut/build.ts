import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import extension from "./extension.ts"

const project = Extension.at(extension, new URL("./extension.ts", import.meta.url).href)
await Effect.runPromise(build(project, { outdir: `${import.meta.dir}/dist` }))
