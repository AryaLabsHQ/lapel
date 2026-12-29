// lapel.benchmarks.ts is project code. Import it apart from the machine stream.
import { dirname } from "node:path"
import { pathToFileURL } from "node:url"
import { Schema } from "effect"
import { Suite } from "../testing/benchmark.ts"
import { watchParent } from "./worker.ts"

const [path] = process.argv.slice(2)
if (!path || !process.send) throw new Error("Missing benchmark file or IPC channel")
using _parent = watchParent()
process.chdir(dirname(path))
const { default: suite } = await import(pathToFileURL(path).href)
const result = await Schema.toStandardSchemaV1(Suite, {
  parseOptions: { onExcessProperty: "error" },
})["~standard"].validate(suite)
// An issue's message can repeat fixture data. Its path holds declared field names.
process.send(
  result.issues
    ? { invalid: (result.issues[0]?.path ?? []).map(String).join(".") }
    : { suite: result.value },
)
