import assert from "node:assert/strict"
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { assertNativeVerification } from "../../examples/markdown-it/test/native.ts"
import { agentProject, events } from "../agent-project.ts"
import { verifyBoth, verifyDisplayless } from "./verify-all.ts"

assert.ok(
  process.platform === "linux" && process.env.LAPEL_FIREFOX_NATIVE === "1",
  "Run bun run test:firefox for isolated native Firefox input",
)

using project = agentProject()
const cwd = project.path
const entry = join(cwd, "extension.ts")
const cli = resolve(import.meta.dir, "../../node_modules/.bin/lapel")
const target = ["--target", "firefox"]

function run(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, cli, ...args, ...target], {
    cwd,
    timeout: 120_000,
  })
  assert.equal(result.exitCode, 0, `${args.join(" ")} failed\n${result.stdout}${result.stderr}`)
  return result.stdout.toString().trim()
}

// The driver must exercise the same bytes a user would package, without a dev bridge.
const verified = assertNativeVerification(
  process.env.LAPEL_BOTH === "1"
    ? verifyBoth(project, cli)
    : JSON.parse(run("verify", "--clean", "--json")),
  "firefox",
)
using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-firefox-"))
const archive = run("zip", "--outdir", join(scratch.path, "bundle")).replace(/^Packaged /, "")
const bytes = readFileSync(archive)
assert.equal(Bun.SHA256.hash(bytes, "hex"), verified.artifact.sha256)
const files = await new Bun.Archive(bytes).files()
const descriptor = files.get("manifest.json")
assert.ok(descriptor)
const manifest = await descriptor.json()
const extensionId = manifest.browser_specific_settings.gecko.id
assert.equal(extensionId, "markdown-it@lapel.example")
assert.deepEqual(manifest.background.scripts, ["worker.js"])
assert.ok(files.has("worker.js"))
for (const [path, file] of files) {
  if (path.endsWith(".js"))
    assert.doesNotMatch(await file.text(), /__LAPEL_|lapel:dev:|lapel\/DevRequest/, path)
}
console.log(
  `Firefox ${verified.browser.version} verified Markdown It ZIP ${verified.artifact.sha256}`,
)

// Standalone scenarios own their production browser until all evidence is recorded.
const shortcut = JSON.parse(run("test", "--id", "copy-as-markdown", "--layer", "browser", "--json"))
assert.equal(shortcut.target, "firefox")
assert.equal(shortcut.stale, false)
assert.equal(shortcut.revision, verified.revision)
assert.equal(shortcut.passed, 1)
assert.ok(
  shortcut.scenarios[0].steps.some(
    (step: { op: string; mode: string }) => step.op === "keyboard.press" && step.mode === "native",
  ),
)

const dev = Bun.spawn([process.execPath, cli, "dev", ...target, "--json", "--headless"], {
  cwd,
  stdout: "pipe",
  stderr: "inherit",
  timeout: 90_000,
})
try {
  const loads = events(dev.stdout)
  const first = (await loads.next()).value
  assert.equal(first.event, "loaded")
  assert.equal(first.stale, false)
  assert.equal(first.loaded, verified.revision)
  assert.equal(first.extensionId, extensionId)
  const source = readFileSync(entry, "utf8")
  const edit = source.replace("Markdown It", "Markdown It Reloaded")
  assert.notEqual(edit, source)
  writeFileSync(entry, edit)
  const reload = (await loads.next()).value
  assert.equal(reload.event, "reloaded")
  assert.equal(reload.stale, false)
  assert.equal(reload.extensionId, extensionId)
  assert.equal(reload.loaded, reload.source)
  assert.equal(reload.loaded, reload.built)
  assert.notEqual(reload.loaded, first.loaded)
  assert.notEqual(reload.artifactSha256, first.artifactSha256)

  // The toolbar fixture uses this live installation. The browser layer verifies
  // an independent production build, so it cannot prove the dev reload took effect.
  const receipt = JSON.parse(run("test", "--id", "Panel/CopyPage", "--layer", "toolbar", "--json"))
  assert.equal(receipt.ok, true)
  assert.equal(receipt.target, "firefox")
  assert.equal(receipt.layer, "toolbar")
  assert.equal(receipt.clipboard, "fixture")
  assert.equal(receipt.clipboardAttempts, 1)
  assert.equal(receipt.stale, false)
  assert.equal(receipt.revision, reload.loaded)
  assert.ok(receipt.passed > 0)
  assert.equal(receipt.passed, receipt.attempted)

  const trace = JSON.parse(run("trace", "--last", "--json"))
  assert.equal(trace.target, "firefox")
  assert.equal(trace.stale, false)
  assert.equal(trace.revision, reload.loaded)
  assert.equal(trace.events.find((event: { root?: boolean }) => event.root)?.id, "Panel/CopyPage")
  console.log(`Firefox retained ${extensionId} and traced a popup copy on ${reload.loaded}`)
} finally {
  dev.kill("SIGTERM")
  await dev.exited
}

if (process.env.LAPEL_BOTH === "1") verifyDisplayless(cli)
