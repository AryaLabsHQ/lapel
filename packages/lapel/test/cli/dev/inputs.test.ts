import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fingerprint, inventory } from "../../../src/cli/dev/inputs.ts"
import { snapshot } from "../../../src/cli/revision.ts"
import { traceBuffer } from "../../../src/cli/trace.ts"

test("only catalog dependencies outside the build can change without a new bundle", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "inputs-"))
  const path = (file: string) => join(tmp.path, file)
  mkdirSync(path("public"))
  writeFileSync(path("extension.ts"), 'import "./declarations.ts"')
  writeFileSync(path("declarations.ts"), "export const name = 'app'")
  writeFileSync(path("lapel.tests.ts"), 'import "./cases.ts"')
  writeFileSync(
    path("cases.ts"),
    `
    import "./helper.ts"
    import "./declarations.ts"
    import "./popup-only.ts"
    import "./public/example.js"
  `,
  )
  writeFileSync(path("helper.ts"), 'import "./cases.ts"')
  writeFileSync(path("popup.ts"), 'import "./popup-only.ts"')
  writeFileSync(path("popup-only.ts"), 'console.log("popup")')
  writeFileSync(path("public/example.js"), 'console.log("public")')
  writeFileSync(path("unknown.test.ts"), "export default []")
  const bundle = await Bun.build({
    entrypoints: [path("popup.ts")],
    target: "browser",
    metafile: true,
  })
  expect(bundle.success).toBe(true)
  const entry = path("extension.ts")
  const previous = snapshot(entry)
  const inputs = inventory(entry, previous, new Set(Object.keys(bundle.metafile?.inputs ?? {})))
  expect([...inputs.tests].sort()).toEqual(["cases.ts", "helper.ts", "lapel.tests.ts"])
  const current = () => fingerprint(snapshot(entry).files, inputs.tests)
  appendFileSync(path("helper.ts"), "\n// case edit")
  expect(current()).toBe(inputs.fingerprint)
  expect(snapshot(entry).revision).not.toBe(previous.revision)
  for (const file of [
    "popup-only.ts",
    "public/example.js",
    "declarations.ts",
    "unknown.test.ts",
    "new.ts",
  ]) {
    const before = current()
    appendFileSync(path(file), "\n// change")
    expect(current()).not.toBe(before)
  }
})

test("replanning retains host observations and discards late roots of prior traces", () => {
  const buffer = traceBuffer()
  const revision = "a".repeat(64)
  const context = { host: "popup", revision } as const
  const event = { ...context, kind: "command", id: "Copy", root: true, event: "started" }
  buffer.record({ ...event, trace: "1".repeat(32) }, 1)
  expect(buffer.last()?.revision).toBe(revision)
  buffer.clearRuns()
  expect(buffer.contexts()).toEqual([context])
  buffer.record({ ...event, trace: "2".repeat(32) }, 2)
  expect(buffer.last()).toBeNull()
  const trace = "3".repeat(32)
  buffer.record({ ...event, trace }, Date.now())
  expect(buffer.last()?.trace).toBe(trace)
})
