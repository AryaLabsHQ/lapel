import { Effect } from "effect"
import { build } from "../../packages/lapel/src/build/index.ts"
import * as Chrome from "../../packages/lapel/src/chrome/index.ts"
import { Extension } from "../../packages/lapel/src/index.ts"
import { CopyPage } from "../../packages/lapel/test/runtime-browser/page.ts"
import { Panel } from "../../packages/lapel/test/runtime-browser/popup.ts"

const Copy = Chrome.ContextMenu(
  "copy",
  { title: "Copy fixture", contexts: ["page", "selection"] },
  CopyPage,
)
const fixture = Extension.make(
  "Runtime",
  { name: "Lapel runtime fixture", version: "1.0.0" },
  Effect.gen(function* () {
    yield* Copy
    yield* Panel
  }),
)
await Effect.runPromise(build(fixture, { outdir: "packages/lapel/test/runtime-browser/dist" }))
