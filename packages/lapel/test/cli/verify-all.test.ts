import { expect, test } from "bun:test"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
function report(cwd: string, ...args: string[]) {
  const child = Bun.spawnSync(
    [process.execPath, cli, "verify", "--all", "--clean", "--plan", "--json", ...args],
    { cwd },
  )
  expect(child.stderr.toString()).toBe("")
  expect(child.exitCode).toBe(1)
  return JSON.parse(child.stdout.toString())
}

test("--all rejects an explicit target, even the default", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "all-"))
  expect(report(temp.path, "--target", "chrome")).toMatchObject({
    ok: false,
    code: "LAPEL_ARGUMENTS",
  })
})

test("a changing target set cannot yield a passing aggregate for unchanged source bytes", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "all-"))
  writeFileSync(
    join(temp.path, "extension.ts"),
    `
    import {Effect} from "effect"
    import {existsSync,writeFileSync} from "node:fs"
    const seen=existsSync(".listed")
    writeFileSync(".listed","")
    const chrome={name:"chrome"}
    const firefox={name:"firefox",id:"volatile@lapel.example"}
    export default {id:"Sample",metadata:{name:"Sample",version:"1",targets:seen?[chrome]:[chrome,firefox]},roots:Effect.void}
  `,
  )
  expect(report(temp.path)).toMatchObject({
    ok: false,
    status: "stale",
    stale: true,
    targets: ["chrome", "firefox"],
    results: [{ target: "chrome", ok: false, status: "stale", stale: true }],
    diagnostics: [{ code: "VerifyStale" }],
  })
})

test("an invalid target declaration has no assumed browser", () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "all-"))
  writeFileSync(
    join(temp.path, "extension.ts"),
    `
    import { Effect } from "effect"
    export default {id:"Sample",metadata:{name:"Sample",version:"1",targets:[]},roots:Effect.void}
  `,
  )
  const invalid = report(temp.path)
  expect(invalid.code).toBe("LAPEL_TARGET")
  expect(invalid.failureId).toMatch(/^verify-[a-f0-9]+$/)
  expect(invalid.rerun).toBe("bun lapel verify --all --clean --plan --json")
  expect(invalid).not.toHaveProperty("target")
})
