import { realpathSync } from "node:fs"
import { dirname, relative, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect, Exit, Schema, type Scope } from "effect"
import { validId } from "../resource.ts"
import { ChromeFixture } from "../testing.ts"

const fields = { id: Schema.String, source: Schema.String }
const Catalog = Schema.Array(
  Schema.Union([
    Schema.Struct({
      ...fields,
      layer: Schema.Literals(["story", "scene", "play"]),
      run: Schema.declare((value): value is Effect.Effect<void, unknown, Scope.Scope> =>
        Effect.isEffect(value),
      ),
    }),
    Schema.Struct({ ...fields, layer: Schema.Literal("chrome"), fixture: ChromeFixture }),
  ]),
)

const [, , path, id, layer] = process.argv
if (!path || !process.send) throw new Error("Missing catalog or IPC channel")
const root = dirname(realpathSync(path))
const module = await import(pathToFileURL(path).href)
const cases = Schema.decodeUnknownSync(Catalog)(module.default)
const refs = cases.map((item) => {
  const file = relative(root, realpathSync(fileURLToPath(item.source)))
    .split(sep)
    .join("/")
  if (!file || file.startsWith("../") || !item.id.split("/").every(validId)) {
    throw new Error("Invalid registration")
  }
  return { file, id: item.id, layer: item.layer }
})

if (!layer) process.send(refs)
else {
  const results = []
  for (const item of cases) {
    if (item.id !== id || item.layer !== layer) continue
    if (item.layer === "chrome") results.push(item.fixture)
    else {
      const exit = await Effect.runPromiseExit(Effect.scoped(item.run))
      results.push(Exit.isSuccess(exit))
    }
  }
  process.send(results)
}
