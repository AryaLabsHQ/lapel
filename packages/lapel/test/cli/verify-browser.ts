import assert from "node:assert/strict"
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { agentProject, commitFixture } from "../../../../tests/agent-project.ts"

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

function run(cwd: string, status: number, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, cli, ...args], { cwd, timeout: 60_000 })
  const output = result.stdout.toString()
  assert.equal(result.exitCode, status, `${args.join(" ")}\n${output}${result.stderr}`)
  return output.trim()
}
function verify(cwd: string, status = 0) {
  return JSON.parse(run(cwd, status, "verify", "--clean", "--json"))
}

using starter = mkdtempDisposableSync(join(root, ".lapel-starter-"))
run(starter.path, 0, "create", ".")
const native = process.platform === "linux"
if (!native) {
  using offHost = mkdtempDisposableSync(join(root, ".lapel-installed-"))
  cpSync(join(root, "tests/browser/installed/fixture"), offHost.path, { recursive: true })
  const file = join(offHost.path, "lapel.tests.ts")
  const catalog = readFileSync(file, "utf8").replace(
    "process.env.LAPEL_FIXTURE_SHA256",
    '"a".repeat(64)',
  )
  writeFileSync(file, catalog)
  const args = ["test", "--layer", "browser", "--id", "Panel", "--json"]
  const only = JSON.parse(run(offHost.path, 1, ...args))
  assert.equal(only.code, "LAPEL_INSTALLATION_OFFLINE")
  assert.equal(only.status, "blocked")
  assert.equal(verify(offHost.path, 1).status, "blocked")
  const mixedCatalog = catalog.replace("process.env.LAPEL_FIXTURE_MIXED", "true")
  writeFileSync(file, mixedCatalog)
  const mixed = JSON.parse(run(offHost.path, 1, ...args))
  assert.equal(mixed.code, "LAPEL_INSTALLATION_OFFLINE")
  assert.equal(mixed.scenarios[0].status, "blocked")
  assert.equal(mixed.scenarios[1].status, "passed")
  const report = verify(offHost.path, 1)
  assert.equal(report.status, "blocked")
  assert.equal(report.receipts.length, 2)
  assert.equal(report.receipts.find(({ id }: { id: string }) => id === "Panel").status, "passed")
  assert.ok(
    report.evidence.some(
      ({ scenario, status }: { scenario: string; status: string }) =>
        scenario === "ReadPanel" && status === "passed",
    ),
  )
  assert.ok(
    report.diagnostics.some(({ code }: { code: string }) => code === "LAPEL_INSTALLATION_OFFLINE"),
  )
  // A real failure in the other case takes precedence over the offline block.
  writeFileSync(
    file,
    mixedCatalog.replace("yield* popup.open(Panel)", 'yield* Effect.die("probe")'),
  )
  const failed = JSON.parse(run(offHost.path, 1, ...args))
  assert.equal(failed.ok, false)
  assert.notEqual(failed.status, "blocked")
  assert.notEqual(failed.code, "LAPEL_INSTALLATION_OFFLINE")
  assert.equal(failed.scenarios[0].status, "blocked")
  assert.equal(failed.scenarios[1].status, "failed")
  console.log(
    "Unavailable offline installation blocked only that case and preserved popup evidence",
  )
}
const generated = verify(starter.path, native ? 0 : 1)
assert.equal(generated.status, native ? "passed" : "blocked")
assert.equal(generated.checks.typecheck, "passed")
assert.equal(generated.evidence[0].required, "keyboard.press")
assert.equal(generated.evidence[0].status, generated.status)
assert.ok(!JSON.stringify(generated).includes("html[style"))
if (native) {
  assert.equal(generated.evidence[0].grade, "native-input")
  assert.equal(generated.evidence[0].outcome, "page.expectAttached")
  const { steps } = generated.receipts[0].scenarios[0]
  assert.ok(steps[1].probe > 0)
  assert.equal(steps[1].probe, steps[3].probe)
}
console.log(`Generated Outline shortcut verification ${generated.status}`)

// Preserve the same extension but remove its registration from discovery.
renameSync(join(starter.path, "lapel.tests.ts"), join(starter.path, "unregistered.ts"))
mkdirSync(join(starter.path, "dist"))
const stale = join(starter.path, "dist/manifest.json")
writeFileSync(stale, "unrecognized user output")
const staleZip = join(starter.path, "dist-bad.zip")
writeFileSync(staleZip, "unrecognized ZIP")
const result = verify(starter.path, 1)
assert.equal(result.ok, false)
assert.equal(result.status, "incomplete")
assert.equal(result.stale, false)
assert.equal(result.checks.typecheck, "passed")
assert.equal(result.checks.chrome, "passed")
assert.equal(result.checks.scenarios, "incomplete")
assert.equal(result.evidence[0].required, "keyboard.press")
assert.equal(result.evidence[0].reason, "missing-test")
assert.ok(result.diagnostics.some(({ code }: { code: string }) => code === "VerifyEmpty"))
assert.deepEqual(result.receipts, [])
assert.equal(readFileSync(stale, "utf8"), "unrecognized user output")
assert.equal(readFileSync(staleZip, "utf8"), "unrecognized ZIP")
const path = run(starter.path, 0, "zip", "--outdir", "independent").replace(/^Packaged /, "")
assert.equal(
  result.artifact.sha256,
  new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex"),
)
console.log(
  "Chrome installed a fresh starter ZIP and rejected the untested shortcut without replacing stale output",
)

using popup = mkdtempDisposableSync(join(root, ".lapel-popup-"))
for (const file of ["page.ts", "popup.ts", "resources.ts", "panel.css"]) {
  copyFileSync(join(import.meta.dir, "../panel", file), join(popup.path, file))
}
writeFileSync(
  join(popup.path, "extension.ts"),
  `
  import { Extension } from "@lapeljs/core"
  import { Panel } from "./resources.ts"
  export default Extension.make("Example",{name:"Example",version:"1.0"},Panel)
`,
)
writeFileSync(
  join(popup.path, "lapel.tests.ts"),
  `
  import { chrome } from "@lapeljs/core/testing"
  export default [chrome("Panel/Read",import.meta.url,{
    html:"<title>Example</title>",click:"p",expect:{selector:"p",text:"private page implementation"}
  })]
`,
)
const checked = verify(popup.path)
assert.equal(checked.ok, true)
assert.equal(checked.checks.chrome, "passed")
assert.equal(checked.checks.scenarios, "passed")
assert.ok(checked.receipts.some((receipt: { layer: string }) => receipt.layer === "chrome"))
for (const receipt of checked.receipts) {
  assert.equal(receipt.revision, checked.revision)
  assert.ok(receipt.attempted > 0)
  assert.equal(receipt.passed, receipt.attempted)
}
assert.equal(checked.evidence[0].grade, "browser-triggered")
assert.equal(checked.evidence[0].outcome, "fixture")
assert.deepEqual(checked.receipts[0].proof, {
  revision: checked.revision,
  catalogSha256: checked.catalogSha256,
  artifactSha256: checked.artifact.sha256,
  target: "chrome",
  browserVersion: checked.browser.version,
  base: null,
})
console.log("A popup fixture earned browser evidence bound to its source, catalog, browser and ZIP")

writeFileSync(
  join(popup.path, "lapel.tests.ts"),
  `
  import { Effect } from "effect"
  import { BrowserTest } from "@lapeljs/core/testing"
  import { Panel } from "./resources.ts"
  export default [BrowserTest.scenario("ReadPage", {
    target:Panel,
    uses:{page:BrowserTest.Page,popup:BrowserTest.Popup},
    run:({page,popup})=>Effect.gen(function*(){
      yield* page.open({html:"<title>Example</title>"})
      yield* popup.open(Panel)
      yield* popup.expectText("p","private page implementation")
      yield* popup.close()
    }),
  })]
`,
)
const standalone = JSON.parse(
  run(popup.path, 0, "test", "--layer", "browser", "--id", "Panel", "--json"),
)
assert.equal(standalone.ok, true)
assert.deepEqual(standalone.scenarios, [
  {
    name: "ReadPage",
    status: "passed",
    steps: [
      { op: "page.open", mode: "fixture", mechanism: "fixture" },
      { op: "popup.open", mode: "browser", mechanism: "cdp", resource: "Panel" },
      { op: "popup.expectText", mode: "browser", mechanism: "cdp" },
      { op: "popup.close", mode: "browser", mechanism: "cdp" },
    ],
  },
])
console.log(
  "A standalone typed scenario opened and observed the installed popup without a dev session",
)

using example = agentProject()
commitFixture(example, "extension.ts")
const catalog = join(example.path, "lapel.tests.ts")

if (process.platform !== "linux") {
  const blocked = verify(example.path, 1)
  assert.equal(blocked.status, "blocked")
  assert.equal(blocked.browser.native, false)
  assert.equal(blocked.checks.chrome, "passed")
  assert.ok(blocked.diagnostics.some(({ code }: { code: string }) => code === "VerifyBlocked"))
  assert.ok(blocked.evidence.some(({ status }: { status: string }) => status === "blocked"))
  console.log("Native interactions stayed blocked outside private Linux displays")
}

copyFileSync(catalog, join(example.path, "cases.ts"))
writeFileSync(
  catalog,
  `
  import { Effect } from "effect"
  import { story } from "@lapeljs/core/testing"
  import cases from "./cases.ts"
  export default [
    ...cases.filter(item=>item.layer!=="browser"),
    story("copy-as-markdown",import.meta.url,Effect.void)
  ]
`,
)
const incomplete = JSON.parse(
  run(example.path, 1, "verify", "--changed", "--base", "HEAD", "--json"),
)
assert.ok(incomplete.plan.base.commit)
assert.ok(incomplete.plan.coverage.unverifiedTriggers.includes("copy-as-markdown"))
assert.deepEqual(incomplete.receipts[0].proof.base, incomplete.plan.base)
assert.equal(incomplete.status, "incomplete")
assert.equal(incomplete.checks.chrome, "passed")
assert.ok(incomplete.receipts.length > 0)
assert.ok(incomplete.receipts.every(({ status }: { status: string }) => status === "passed"))
assert.ok(
  incomplete.diagnostics.some(
    ({ code, resource }: { code: string; resource: string }) =>
      code === "VerifyMissingTrigger" && resource === "copy-as-markdown",
  ),
)
console.log("Passing Story, Scene, Play and Chrome tests could not certify a shortcut")

writeFileSync(
  join(example.path, "lapel.tests.ts"),
  `
  import { Effect } from "effect"
  import { story } from "@lapeljs/core/testing"
  export default [story("Panel/CopyPage", import.meta.url, Effect.die("CANARY"))]
`,
)
const failed = verify(example.path, 1)
assert.equal(failed.ok, false)
assert.equal(failed.checks.scenarios, "failed")
assert.equal(failed.receipts[0].failed, 1)
assert.ok(!JSON.stringify(failed).includes("CANARY"))
console.log("A failed scenario rejected the clean package without printing its cause")

writeFileSync(
  join(example.path, "lapel.tests.ts"),
  `
  import { writeFileSync } from "node:fs"
  import { Effect } from "effect"
  import { story } from "@lapeljs/core/testing"
  import browser from "./test/Browser.cases.ts"
  export default [
    story("Panel/CopyPage", import.meta.url, Effect.void),
    story("Panel/CopyPage", import.meta.url, Effect.sync(() => {
      writeFileSync(new URL("./edited.ts", import.meta.url), "export {}", {flag:"wx"})
    })),
    ...browser,
  ]
`,
)
const edited = verify(example.path, 1)
assert.equal(edited.stale, true)
assert.equal(edited.checks.scenarios, "stale")
assert.ok(edited.plan.affected.tests.some((item: { layer: string }) => item.layer === "browser"))
assert.deepEqual(
  edited.diagnostics.map((item: { code: string }) => item.code),
  ["VerifyStale"],
)
assert.ok(
  edited.evidence.every(
    (item: { status: string; reason?: string }) => item.status === "stale" && !item.reason,
  ),
)
assert.equal(edited.receipts.length, 1)
assert.equal(edited.receipts[0].stale, true)
assert.equal(edited.receipts[0].attempted, 2)
assert.equal(edited.receipts[0].passed, 2)
console.log("An edit during a grouped test invalidated the verification and its receipt")
