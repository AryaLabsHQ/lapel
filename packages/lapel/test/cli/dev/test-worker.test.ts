import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Inspection } from "../../../src/cli/check.ts"
import { TestWorkers } from "../../../src/cli/dev/test-worker.ts"
import { sourceRevision } from "../../../src/cli/revision.ts"
import { runTests } from "../../../src/cli/tests.ts"

const id = "Panel/CopyPage"
const command = { type: "test", layer: "story", id } as const
const file = "lapel.tests.ts"
function project(body: string, withScene = false) {
  const scratch = join(import.meta.dir, "../../../../../.lapel")
  mkdirSync(scratch, { recursive: true })
  const temp = mkdtempDisposableSync(join(scratch, "standby-"))
  const entry = join(temp.path, "extension.ts")
  writeFileSync(entry, "")
  writeFileSync(
    join(temp.path, file),
    `
    import { appendFileSync, writeFileSync, existsSync } from "node:fs"
    import { forTargets, scene, story } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    appendFileSync(import.meta.dir+"/.imports",process.pid+"\\n")
    const run=Effect.sync(()=>{appendFileSync(import.meta.dir+"/.attempts","1");${body}})
    export default [
      forTargets(["firefox"], story("${id}", import.meta.url, Effect.die("wrong target"))),
      story("${id}",import.meta.url,run)${withScene ? `, scene("${id}",import.meta.url,run)` : ""}]
  `,
  )
  const graph: Inspection = {
    target: "chrome",
    ok: true,
    revision: sourceRevision(entry),
    permissions: {},
    nodes: [{ id, type: "Browser.PopupCommand", permissions: [], uses: [] }],
    tests: [
      { id, layer: command.layer, file },
      ...(withScene ? [{ id, layer: "scene", file }] : []),
    ],
  }
  const workers = new TestWorkers(entry, join(temp.path, "dist"))
  return {
    entry,
    graph,
    workers,
    imported: join(temp.path, ".imports"),
    attempts: join(temp.path, ".attempts"),
    async [Symbol.asyncDispose]() {
      await workers.close()
      temp[Symbol.dispose]()
    },
  }
}

test("standby imports no project code, executes one selection per process and reaps on reload", async () => {
  await using p = project("")
  p.workers.prime({ ...p.graph, tests: [] })
  expect(await p.workers.run(command, p.graph, () => true)).toBeNull()
  p.workers.prime(p.graph)
  await expect(
    p.workers.run({ ...command, layer: "scene" }, p.graph, () => true),
  ).rejects.toMatchObject({ fields: { code: "NoMatchingTests" } })
  await expect(p.workers.run(command, { ...p.graph, nodes: [] }, () => true)).rejects.toMatchObject(
    { fields: { code: "LAPEL_TEST_RESOURCE" } },
  )
  expect(existsSync(p.imported)).toBe(false)
  for (let i = 0; i < 2; i++) {
    expect(await p.workers.run(command, p.graph, () => true)).toMatchObject({
      revision: p.graph.revision,
      id,
      layer: "story",
      attempted: 1,
      passed: 1,
      failed: 0,
      stale: false,
    })
  }
  expect(new Set(readFileSync(p.imported, "utf8").trim().split("\n")).size).toBe(2)
  expect(readFileSync(p.attempts, "utf8")).toBe("11")
  await p.workers.close()
  expect(await p.workers.run(command, p.graph, () => true)).toBeNull()
})

test("a second warm layer is isolated from a discarded first worker and closed on reload", async () => {
  await using p = project("", true)
  const scene = { ...command, layer: "scene" } as const
  p.workers.prime(p.graph)
  // An invalidated preflight consumes one standby without executing or replenishing it.
  await expect(p.workers.run(command, p.graph, () => false)).rejects.toMatchObject({
    fields: { code: "LAPEL_SESSION_STALE" },
  })
  expect(existsSync(p.imported)).toBe(false)
  expect(await p.workers.run(scene, p.graph, () => true)).toMatchObject({
    layer: "scene",
    attempted: 1,
    passed: 1,
    stale: false,
  })
  expect(readFileSync(p.attempts, "utf8")).toBe("1")
  await p.workers.close()
  expect(await p.workers.run(command, p.graph, () => true)).toBeNull()
  expect(await p.workers.run(scene, p.graph, () => true)).toBeNull()
})

test("a stale preflight or changed catalog never runs an Effect", async () => {
  await using p = project("")
  p.workers.prime(p.graph)
  await expect(p.workers.run(command, p.graph, () => false)).rejects.toMatchObject({
    fields: { code: "LAPEL_SESSION_STALE" },
  })
  expect(existsSync(p.imported)).toBe(false)
  p.workers.prime(p.graph)
  const mismatch = { ...p.graph, tests: p.graph.tests.concat(p.graph.tests) }
  await expect(p.workers.run(command, mismatch, () => true)).rejects.toMatchObject({
    fields: { code: "LAPEL_SESSION_STALE" },
  })
  expect(existsSync(p.attempts)).toBe(false)
})

test("an edit during execution marks a receipt stale and a defect never triggers a retry", async () => {
  await using p = project(
    'writeFileSync(import.meta.dir+"/extension.ts","// edited"); throw new Error("private-value")',
  )
  p.workers.prime(p.graph)
  const result = await p.workers.run(
    command,
    p.graph,
    () => sourceRevision(p.entry) === p.graph.revision,
  )
  expect(result).toMatchObject({
    attempted: 1,
    passed: 0,
    failed: 1,
    failedCases: [1],
    stale: true,
  })
  expect(JSON.stringify(result)).not.toContain("private-value")
  expect(readFileSync(p.attempts, "utf8")).toBe("1")
})

test("a lost result after dispatch never falls back to a second execution", async () => {
  await using p = project("process.exit(2)")
  p.workers.prime(p.graph)
  await expect(p.workers.run(command, p.graph, () => true)).rejects.toMatchObject({
    fields: { code: "InvalidTestCatalog" },
  })
  expect(readFileSync(p.attempts, "utf8")).toBe("1")
})

test("worker exits if its dev parent disconnects while waiting", async () => {
  const ready = Promise.withResolvers<void>()
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../../../src/cli/test-worker.ts"), "--standby"],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ipc(message) {
        if (message === "ready") ready.resolve()
      },
    },
  )
  try {
    await ready.promise
    child.disconnect()
    expect(await child.exited).toBe(1)
  } finally {
    child.kill("SIGKILL")
  }
})

test("cold and standby workers resolve relative fixtures from the extension", async () => {
  await using p = project('if (!existsSync("./lapel.tests.ts")) throw new Error("wrong directory")')
  p.workers.prime(p.graph)
  const cold = await runTests({ ...command, entry: p.entry, revision: p.graph.revision })
  expect(cold.passed).toBe(1)
  expect(await p.workers.run(command, p.graph, () => true)).toEqual(cold)
})
