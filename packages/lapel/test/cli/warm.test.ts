import { expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { listen } from "../../src/cli/dev/ipc.ts"
import { Diagnostic } from "../../src/cli/protocol.ts"
import { sourceRevision } from "../../src/cli/revision.ts"
import { inspectionCache, warmGraph, warmReport } from "../../src/cli/warm.ts"

const cli = resolve(import.meta.dir, "../../src/cli/lapel.ts")
function fixture() {
  const root = resolve(import.meta.dir, "../../.lapel")
  mkdirSync(root, { recursive: true })
  return mkdtempDisposableSync(join(root, "warm-"))
}

async function query(cwd: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 8000,
  })
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(err).toBe("")
  return { code, report: JSON.parse(out) }
}

test("warm inspection serves the accepted revision only and invalidates cached views", async () => {
  using tmp = fixture()
  const entry = join(tmp.path, "extension.ts")
  cpSync(resolve(import.meta.dir, "../../src/cli/starter"), tmp.path, { recursive: true })
  const source = () => sourceRevision(entry)
  let loaded = source()
  const graph = (await query(tmp.path, "inspect", "--json")).report
  expect(graph.revision).toBe(loaded)
  const status = () => ({ source: source(), loaded, stale: source() !== loaded })
  const inspect = inspectionCache(entry, status, () => graph)
  expect(await inspect()).toBe(graph)
  const view = await inspect("Page/Mark")
  expect(view).toMatchObject({ ok: true, id: "Page/Mark", revision: loaded })
  expect(await inspect("Page/Mark")).toBe(view)
  const close = await listen(entry, async (command) =>
    command.type === "inspect" ? inspect(command.id) : null,
  )
  try {
    expect((await query(tmp.path, "inspect", "--json")).report).toEqual(graph)
    expect(
      (await query(tmp.path, "inspect", "extension.ts", "--id", "Page/Mark", "--json")).report,
    ).toMatchObject(view ?? {})
    const typo = await query(tmp.path, "inspect", "--typo", "--json")
    expect(typo.code).toBe(1)
    expect(typo.report.ok).toBe(false)
    writeFileSync(entry, "export const =")
    expect(await warmGraph(entry, "Page/Mark")).toBeUndefined()
    const invalid = await query(tmp.path, "inspect", "--json")
    expect(invalid.code).toBe(1)
    expect(invalid.report.ok).toBe(false)
    writeFileSync(
      entry,
      'import { Effect } from "effect"; import { Extension } from "@lapeljs/core"; export default Extension.make("Changed",{name:"Restored",version:"2"},Effect.void)',
    )
    loaded = source()
    const fresh = await query(tmp.path, "inspect", "--json")
    expect(fresh.report).toMatchObject({
      ok: true,
      revision: loaded,
      manifest: { name: "Restored" },
    })
    expect((await query(tmp.path, "inspect", "--id", "Page/Mark", "--json")).code).toBe(1)
  } finally {
    close()
  }
}, 30000)

test("only canonical requests attach and an ambiguous check is never repeated", async () => {
  using tmp = fixture()
  const entry = join(tmp.path, "extension.ts")
  const revision = "d".repeat(64)
  const accepted = {
    ok: true,
    target: "chrome",
    revision,
    stale: false,
    planOrigin: "dev",
    session: { source: revision, built: revision, loaded: revision, stale: false },
    checks: { plan: "passed" },
    affected: { ids: [] },
    changed: [],
  }
  let response: unknown = accepted
  const calls: string[] = []
  const close = await listen(entry, async (command) => {
    calls.push(command.type)
    if (response instanceof Diagnostic) throw response
    return response
  })
  try {
    for (const argv of [
      ["check", entry, "--json"],
      ["check", entry, "--changed", "--extra", "--json"],
      ["inspect", entry, "--id", "--json"],
      ["inspect", entry, "--id", "X", "--id", "Y", "--json"],
    ]) {
      expect(await warmReport(argv)).toBeUndefined()
    }
    expect(calls).toEqual([])
    const check = () => query(tmp.path, "check", "--changed", "--json")
    expect((await check()).report).toMatchObject({
      command: "check",
      ok: true,
      revision,
      changed: [],
    })
    response = { ...accepted, session: { ...accepted.session, loaded: "b".repeat(64) } }
    const uncertain = await check()
    expect(uncertain.code).toBe(1)
    expect(uncertain.report).toMatchObject({ code: "LAPEL_SESSION_UNAVAILABLE", ok: false })
    expect(calls).toEqual(["check", "check"])
    response = new Diagnostic({
      code: "LAPEL_TEST_RESOURCE",
      phase: "test",
      message: "Unknown test resource",
      next: "Use inspect.",
    })
    expect((await check()).report).toMatchObject({ code: "LAPEL_TEST_RESOURCE", ok: false })
    response = null
    expect(await warmReport(["check", entry, "--changed", "--json"])).toBeUndefined()
    response = { ok: true, revision, id: "wrong", uses: [], tests: [] }
    expect(await warmGraph(entry, "right")).toBeUndefined()
  } finally {
    close()
  }
  expect(await warmReport(["check", entry, "--changed", "--json"])).toBeUndefined()
})

test("warm tests accept only the requested layer, fresh counts and sanitized results", async () => {
  using tmp = fixture()
  const entry = join(tmp.path, "extension.ts")
  const id = "Panel/CopyPage"
  const layer = "story"
  const revision = "a".repeat(64)
  const receipt = {
    id,
    layer,
    revision,
    attempted: 2,
    passed: 2,
    failed: 0,
    failedCases: [],
    stale: false,
  }
  let result: unknown = { ...receipt, privateLog: "canary" }
  let requests = 0
  const close = await listen(entry, async (command) => {
    requests++
    expect(command).toEqual({ type: "test", id, layer })
    return result
  })
  const args = ["test", entry, "--id", id, "--layer", layer, "--json"]
  try {
    for (const other of ["unknown", "chrome", "toolbar", "browser", "--help"]) {
      expect(await warmReport([...args.slice(0, 5), other, "--json"])).toBeUndefined()
    }
    expect(requests).toBe(0)
    const pass = await query(tmp.path, "test", "--id", id, "--layer", layer, "--json")
    expect(pass.code).toBe(0)
    expect(pass.report).toEqual({
      ...receipt,
      target: "chrome",
      command: "test",
      schemaVersion: 1,
      ok: true,
    })
    const stopFirefox = await listen(
      entry,
      async () => ({ ...receipt, attempted: 1, passed: 1 }),
      "firefox",
    )
    try {
      const firefox = await query(
        tmp.path,
        "test",
        "--target",
        "firefox",
        "--id",
        id,
        "--layer",
        layer,
        "--json",
      )
      expect(firefox.report).toEqual({
        ...receipt,
        target: "firefox",
        attempted: 1,
        passed: 1,
        command: "test",
        schemaVersion: 1,
        ok: true,
      })
      expect(requests).toBe(1)
    } finally {
      stopFirefox()
    }
    result = { ...receipt, passed: 1, failed: 1, failedCases: [2] }
    const failed = await query(tmp.path, ...args)
    expect(failed.code).toBe(1)
    expect(failed.report).toMatchObject({ ok: false, failedCases: [2] })
    result = { ...receipt, stale: true }
    expect(await warmReport(args)).toMatchObject({ ok: false, stale: true })
    const bad = [
      { id: "Other" },
      { layer: "play" },
      { revision: "stale" },
      { attempted: 0, passed: 0 },
      { attempted: 1 },
      { passed: 1, failed: 1, failedCases: [3] },
    ]
    for (const mismatch of bad) {
      result = { ...receipt, ...mismatch }
      expect(await warmReport(args)).toMatchObject({ ok: false, code: "LAPEL_SESSION_UNAVAILABLE" })
    }
    expect(requests).toBe(3 + bad.length)
    result = null
    expect(await warmReport(args)).toBeUndefined()
  } finally {
    close()
  }
})
