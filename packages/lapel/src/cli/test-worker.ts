import { realpathSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { Effect, Exit, Schema, type Scope } from "effect"
import { validId } from "../resource.ts"
import { targetNames } from "../target.ts"
import { BrowserScenario, runScenario } from "../testing/session.ts"
import { ToolbarFixture, testLayers } from "../testing.ts"
import { appliesTo, TargetName, TestRef, TestTargets } from "./protocol.ts"
import { sourceRevision } from "./revision.ts"
import { watchParent } from "./worker.ts"

const Task = Schema.Struct({
  entry: Schema.String,
  target: TargetName,
  outdir: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  revision: Schema.String,
  tests: Schema.Array(TestRef),
  id: Schema.String,
  layer: Schema.Literals(testLayers),
})

async function waitForTask() {
  const request = new Promise<unknown>((resolve) => process.once("message", resolve))
  if (process.argv[2] === "--standby")
    await Promise.all([
      import("effect/ui/html/testing"),
      import("effect/ui/testing"),
      import("../chrome/index.ts"),
      import("../index.ts"),
    ])
  process.send?.("ready")
  return Schema.decodeUnknownSync(Task)(await request)
}

const fields = { id: Schema.String, source: Schema.String }
const Catalog = Schema.Array(
  Schema.Union([
    Schema.Struct({
      ...fields,
      layer: Schema.Literals(["story", "scene", "play"]),
      targets: Schema.optionalKey(TestTargets),
      run: Schema.declare((value): value is Effect.Effect<void, unknown, Scope.Scope> =>
        Effect.isEffect(value),
      ),
    }),
    Schema.Struct({
      ...fields,
      layer: Schema.Literal("toolbar"),
      targets: Schema.optionalKey(TestTargets),
      fixture: ToolbarFixture,
    }),
    Schema.Struct({
      ...fields,
      layer: Schema.Literal("chrome"),
      targets: Schema.optionalKey(Schema.Tuple([Schema.Literal("chrome")])),
      fixture: ToolbarFixture,
    }),
    Schema.Struct({ ...BrowserScenario.fields, targets: Schema.optionalKey(TestTargets) }),
  ]),
)

using _parent = watchParent()
const task =
  process.argv[2] === "--standby" || process.argv[2] === "--suite" ? await waitForTask() : null
const path = task ? join(dirname(task.entry), "lapel.tests.ts") : process.argv[2]
const id = task?.id ?? process.argv[3]
const layer = task?.layer ?? process.argv[4]
if (!path || !process.send) throw new Error("Missing catalog or IPC channel")
// Resolve fixture reads from the extension, even when the CLI ran in a parent directory.
process.chdir(dirname(path))
const root = dirname(realpathSync(path))
const module = await import(pathToFileURL(path).href)
const catalog = Schema.decodeUnknownSync(Catalog)(module.default)
// Discovery returns the full catalog. Filter before standby compares registrations
// and before a runner executes cases that share an ID and layer.
const target = task?.target ?? Schema.decodeUnknownSync(TargetName)(process.argv[5] ?? "chrome")
const cases = layer ? catalog.filter((item) => appliesTo(item, target)) : catalog
const names = new Set<string>()
const refs = cases.map((item) => {
  const file = relative(root, realpathSync(fileURLToPath(item.source ?? pathToFileURL(path))))
    .split(sep)
    .join("/")
  if (!file || file.startsWith("../") || !item.id.split("/").every(validId)) {
    throw new Error("Invalid registration")
  }
  const ref = {
    file,
    id: item.id,
    layer: item.layer,
    ...(item.targets && { targets: item.targets }),
  }
  if (item.layer !== "browser") return ref
  for (const target of item.targets ?? targetNames) {
    const key = JSON.stringify([target, item.id, item.name])
    if (names.has(key)) throw new Error("Duplicate scenario")
    names.add(key)
  }
  return { ...ref, name: item.name, uses: item.uses }
})

if (
  task &&
  (sourceRevision(task.entry, task.outdir) !== task.revision ||
    !isDeepStrictEqual(refs, task.tests))
) {
  process.send("stale")
} else if (!layer) process.send(refs)
else {
  const results = []
  for (const item of cases) {
    if (item.id !== id || item.layer !== layer) continue
    if (item.layer === "chrome" || item.layer === "toolbar") results.push(item.fixture)
    else if (item.layer === "browser") {
      if (item.name !== task?.name) continue
      let pending = false
      const exit = await Effect.runPromiseExit(
        runScenario(item, (step) =>
          Effect.tryPromise(async () => {
            if (pending) throw new Error("Overlapping browser operations")
            pending = true
            try {
              const reply = new Promise<unknown>((resolve) => process.once("message", resolve))
              process.send?.({ step })
              if ((await reply) !== true) throw new Error("Browser operation failed")
            } finally {
              pending = false
            }
          }),
        ),
      )
      results.push(Exit.isSuccess(exit))
    } else {
      const exit = await Effect.runPromiseExit(Effect.scoped(item.run))
      results.push(Exit.isSuccess(exit))
    }
  }
  process.send(results)
}
