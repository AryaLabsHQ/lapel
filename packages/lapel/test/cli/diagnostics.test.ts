import { expect, test } from "bun:test"
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempDisposableSync,
  rmdirSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { endpoint } from "../../src/cli/dev/channel.ts"
import { projectReport } from "../../src/cli/report.ts"

const starter = join(import.meta.dir, "../../src/cli/starter")
function project() {
  const root = join(import.meta.dir, "../../.lapel")
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, "diagnostics-"))
  cpSync(starter, temp.path, { recursive: true })
  return temp
}

test("a rejected host names the implementation, field, expected host and next lookup", async () => {
  using temp = project()
  writeFileSync(
    join(temp.path, "page.ts"),
    `
    import {Page} from "./resources.ts"
    import * as Chrome from "@lapeljs/core/chrome"
    export default Page.implement({
      Mark: {uses:{close:Chrome.closePopup},run:()=>{throw new Error("PRIVATE")}},
    })
  `,
  )
  const result = await projectReport("check", join(temp.path, "extension.ts"), "changed")
  expect(result).toMatchObject({
    ok: false,
    code: "LAPEL_BINDING_HOST",
    phase: "plan",
    source: "page.ts",
    resource: "Page/Mark",
    field: "Mark.uses.close",
    binding: "Popup/close",
    expected: ["popup"],
    actual: "content",
    next: "bun lapel api Browser.closePopup --json",
  })
  expect(JSON.stringify(result)).not.toContain("PRIVATE")
  expect(JSON.stringify(result)).not.toContain(temp.path)
})

test("Safari diagnostics name the target declaration and shortcut settings fallback", async () => {
  using temp = project()
  const entry = join(temp.path, "extension.ts")
  const inspect = () => projectReport("inspect", entry, undefined, "safari")
  expect(await inspect()).toMatchObject({
    code: "LAPEL_TARGET_UNDECLARED",
    target: "safari",
    next: expect.stringContaining("Safari.Target"),
  })
  const binding = join(import.meta.dir, "../../src/binding.ts")
  writeFileSync(
    entry,
    `
    import { Extension } from "@lapeljs/core"
    import * as Browser from "@lapeljs/core/browser"
    import * as Safari from "@lapeljs/core/safari"
    import { discover, resolve } from ${JSON.stringify(binding)}
    export default Extension.make("Settings", {
      name: "Settings", version: "1", targets: [Safari.Target()]
    }, discover("Panel/Settings", "popup", resolve({ open: Browser.openShortcuts }, "popup")))
  `,
  )
  expect(await inspect()).toMatchObject({
    code: "LAPEL_TARGET_UNSUPPORTED",
    target: "safari",
    capability: "openShortcuts",
    next: expect.stringContaining("Browser.whenSupported"),
  })
})

test("a missing implementation never discloses the absolute module URL", async () => {
  using temp = project()
  writeFileSync(join(temp.path, "page.ts"), "export default {}")
  const result = await projectReport("inspect", join(temp.path, "extension.ts"))
  expect(result).toMatchObject({
    ok: false,
    code: "LAPEL_ACTION_CONTRACT",
    phase: "plan",
    source: "page.ts",
    resource: "Page",
  })
  expect(JSON.stringify(result)).not.toContain("file:///")
  expect(JSON.stringify(result)).not.toContain(temp.path)
})

for (const resource of ["Page", "Panel"]) {
  test(`a syntax error in ${resource} identifies the failed resource module`, async () => {
    using temp = project()
    const entry = join(temp.path, "extension.ts")
    const source = resource === "Page" ? "page.ts" : "ui/Panel.ts"
    if (resource === "Panel") {
      mkdirSync(join(temp.path, "ui"))
      writeFileSync(
        entry,
        `
        import { Extension } from "@lapeljs/core"
        import * as Chrome from "@lapeljs/core/chrome"
        const panel = Chrome.Popup("Panel", { title: "Test", entry: "./ui/Panel.ts" })
        export default Extension.make("Test", { name: "Panel", version: "1.0" }, panel)
      `,
      )
    }
    writeFileSync(join(temp.path, source), "const PRIVATE_SYNTAX = ;")
    const result = await projectReport("check", entry, "changed")
    expect(result).toMatchObject({
      ok: false,
      code: "LAPEL_ENTRY_LOAD",
      phase: "load",
      source,
      resource,
      next: expect.stringContaining("syntax"),
    })
    expect(JSON.stringify(result)).not.toContain("PRIVATE_SYNTAX")
    expect(JSON.stringify(result)).not.toContain(temp.path)
  })
}

test("unhandled module errors and invalid imports stay out of the inspection report", async () => {
  using temp = project()
  const entry = join(temp.path, "extension.ts")
  for (const body of ['import "./PRIVATE_MISSING.ts"', 'throw new Error("PRIVATE_INIT")']) {
    writeFileSync(join(temp.path, "page.ts"), body)
    const result = await projectReport("inspect", entry)
    expect(result).toMatchObject({
      ok: false,
      code: "LAPEL_ENTRY_LOAD",
      source: "page.ts",
      resource: "Page",
    })
    expect(JSON.stringify(result)).not.toContain("PRIVATE")
    expect(JSON.stringify(result)).not.toContain(temp.path)
  }
})

test("a generic plan failure never attributes an unknown cause to the root definition", async () => {
  using temp = project()
  const entry = join(temp.path, "extension.ts")
  writeFileSync(
    entry,
    `
    import { Extension } from "@lapeljs/core"
    import { Effect } from "effect"
    export default Extension.make("Test", { name: "Panel", version: "1.0" }, Effect.die("PRIVATE"))
  `,
  )
  const result = await projectReport("inspect", entry)
  expect(result).toMatchObject({ ok: false, code: "LAPEL_PLAN" })
  expect(result).not.toHaveProperty("source")
  expect(JSON.stringify(result)).not.toContain("PRIVATE")
})

test("a full check reports an unavailable session separately from the fresh plan", async () => {
  using temp = project()
  const entry = join(temp.path, "extension.ts")
  const { root } = endpoint(entry)
  mkdirSync(root, { mode: 0o700 })
  try {
    const full = await projectReport("check", entry)
    expect(full).toMatchObject({
      ok: true,
      session: null,
      planOrigin: "fresh",
      sessionDiagnostic: {
        code: "LAPEL_SESSION_INACTIVE",
        phase: "dev",
        next: expect.stringContaining(root),
      },
    })
    const incremental = await projectReport("check", entry, "changed")
    expect(incremental).toMatchObject({ ok: false, phase: "dev" })
    chmodSync(root, 0o750)
    expect(await projectReport("check", entry)).toMatchObject({ ok: false, phase: "dev" })
  } finally {
    rmdirSync(root)
  }
})

test("text commands explain a failed import while machine reports redact the cause", () => {
  using temp = project()
  const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
  writeFileSync(join(temp.path, "page.ts"), 'throw new Error("PRIVATE_INIT_FAILURE")')
  const run = (...args: string[]) => {
    const child = Bun.spawnSync([process.execPath, cli, ...args], { cwd: temp.path })
    expect(child.exitCode).toBe(1)
    return { stdout: child.stdout.toString(), stderr: child.stderr.toString() }
  }
  for (const command of ["inspect", "build", "zip"]) {
    const { stderr } = run(command)
    expect(stderr).toContain("page.ts")
    expect(stderr).toContain("PRIVATE_INIT_FAILURE")
  }
  for (const args of [["inspect"], ["check", "--changed"], ["verify", "--clean"]]) {
    const { stdout, stderr } = run(...args, "--json")
    expect(stderr).toBe("")
    expect(stdout).not.toContain(temp.path)
    expect(stdout).not.toContain("PRIVATE_INIT_FAILURE")
    expect(JSON.parse(stdout)).toMatchObject(
      args[0] === "verify"
        ? { ok: false, checks: { build: "failed" } }
        : { ok: false, code: "LAPEL_ENTRY_LOAD", source: "page.ts", resource: "Page" },
    )
  }
}, 20_000)
