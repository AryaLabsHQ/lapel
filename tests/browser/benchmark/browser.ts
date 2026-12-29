import assert from "node:assert/strict"
import {
  cpSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Behavior only. A shared machine says nothing useful about durations.
const root = join(import.meta.dir, "../../..")
const cli = join(root, "packages/lapel/src/cli/lapel.ts")
using work = mkdtempDisposableSync(join(realpathSync(tmpdir()), "lapel-benchmark-browser-"))
/** A failed assertion must not leave a benchmark running. */
await using children = new AsyncDisposableStack()

/** Give each command its own temporary folder, so whatever it leaves behind is visible. */
function start(cwd: string, name: string, args: string[]) {
  const temporary = join(work.path, name)
  mkdirSync(temporary)
  const child = Bun.spawn([process.execPath, cli, ...args], {
    cwd,
    env: {
      ...process.env,
      TMPDIR: temporary,
      // Hosted Linux runners refuse Chrome's sandbox. These pages are this folder's own fixtures.
      ...(process.platform === "linux" && { LAPEL_TEST_NO_SANDBOX: "1" }),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const finished = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, code]) => ({ stdout, stderr, code }))
  children.defer(async () => {
    child.kill("SIGINT")
    await finished
  })
  const left = () => readdirSync(temporary).filter((entry) => entry.startsWith("lapel-"))
  return { child, finished, left }
}

async function json(cwd: string, name: string, args: string[], code: number) {
  const { finished, left } = start(cwd, name, ["benchmark", ...args, "--json"])
  const result = await finished
  assert.equal(result.code, code, result.stdout + result.stderr)
  assert.deepEqual(left(), [])
  for (const secret of ["Paragraph", "#editor", "fixture.test", work.path])
    assert.ok(!result.stdout.includes(secret), `The report contains ${secret}`)
  return JSON.parse(result.stdout)
}

function replace(file: string, from: string, to: string) {
  const text = readFileSync(file, "utf8")
  assert.ok(text.includes(from), `${file} has no ${from}`)
  writeFileSync(file, text.replace(from, to))
}

/** Both builds are the same, so everything but the times is known. */
async function compares() {
  const old = join(work.path, "old")
  const built = await start(import.meta.dir, "build", ["build", "--outdir", old]).finished
  assert.equal(built.code, 0, built.stderr)
  // Other frameworks choose their own popup path.
  const moved = join(work.path, "moved")
  cpSync(old, moved, { recursive: true })
  mkdirSync(join(moved, "panel"))
  renameSync(join(moved, "popup.html"), join(moved, "panel/index.html"))
  replace(join(moved, "panel/index.html"), 'src="popup.js"', 'src="../popup.js"')
  replace(join(moved, "manifest.json"), "popup.html", "panel/index.html?from=toolbar")
  const reports = await Promise.all([
    compare("LongNote", old),
    compare("CopyPage", moved),
    compare("ArticleOutline", old),
  ])
  return reports[0]
}

async function compare(scenario: string, old: string) {
  const report = await json(
    import.meta.dir,
    `compare-${scenario}`,
    ["--scenario", scenario, "--cold", "1", "--warm", "2", "--compare", old],
    0,
  )
  assert.deepEqual(
    report.scenarios.map(({ name }: { name: string }) => name),
    [scenario],
  )
  for (const { name, startup, cold, warm } of report.scenarios) {
    assert.deepEqual(startup.current, startup.baseline)
    assert.equal(startup.percent, 0)
    const moments = ["contentful", "scripts", "ready", "shown", "settled"]
    if (name === "LongNote") moments.push("shell")
    for (const [mode, count] of [
      [cold, 1],
      [warm, 2],
    ])
      for (const build of [mode.current, mode.baseline]) {
        assert.deepEqual(Object.keys(build).sort(), moments.toSorted(), name)
        for (const { samples } of Object.values<{ samples: number[] }>(build))
          assert.equal(samples.length, count, name)
        const { ready, shown, settled, shell = ready } = build
        for (let open = 0; open < count; open++) {
          assert.ok(shell.samples[open] <= ready.samples[open], name)
          assert.ok(ready.samples[open] <= shown.samples[open], name)
          assert.ok(shown.samples[open] <= settled.samples[open], name)
        }
      }
  }
  assert.ok(report.limits.every(({ ok }: { ok: boolean }) => ok))
  return report.chrome
}

function variant(name: string, edits: Record<string, string>) {
  const directory = join(work.path, `${name}-project`)
  cpSync(import.meta.dir, directory, { recursive: true })
  mkdirSync(join(directory, "node_modules/@lapeljs"), { recursive: true })
  symlinkSync(join(root, "packages/lapel"), join(directory, "node_modules/@lapeljs/core"))
  symlinkSync(
    realpathSync(join(root, "packages/lapel/node_modules/effect")),
    join(directory, "node_modules/effect"),
  )
  for (const [from, to] of Object.entries(edits))
    replace(join(directory, "lapel.benchmarks.ts"), from, to)
  return directory
}

/** A page that never becomes usable names the conditions it missed. */
async function reportsUnmet() {
  const directory = variant("unmet", {
    "atLeast: 240": "atLeast: 241",
    '"button", text': '"[", text',
  })
  const open = (name: string, scenario: string) =>
    json(directory, name, ["--scenario", scenario, "--cold", "1", "--warm", "0"], 1)
  const [unmet, invalid] = await Promise.all([open("unmet", "LongNote"), open("bad", "CopyPage")])
  assert.equal(unmet.code, "LAPEL_BENCHMARK_OPEN")
  assert.equal(unmet.resource, "Editor")
  assert.equal(unmet.field, "ready[1].atLeast")
  assert.equal(invalid.code, "LAPEL_BENCHMARK_OPEN")
  assert.equal(invalid.resource, "Panel")
  assert.match(invalid.message, /invalid selector/)
}

/** An address can leave out the root path. */
async function opensOrigin() {
  const directory = variant("origin", { "article.fixture.test/long": "article.fixture.test" })
  const report = await json(
    directory,
    "origin",
    ["--scenario", "ArticleOutline", "--cold", "1", "--warm", "0"],
    0,
  )
  assert.equal(report.scenarios[0].cold.current.ready.samples.length, 1)
}

/** Interrupting closes Chrome and removes every profile. */
async function stops() {
  const { child, finished, left } = start(import.meta.dir, "stop", [
    "benchmark",
    "--scenario",
    "LongNote",
    "--cold",
    "0",
    "--warm",
    "1000",
  ])
  const deadline = Date.now() + 60_000
  const measuring = () =>
    left().some((entry) =>
      readdirSync(join(work.path, "stop", entry)).some((name) => name.startsWith("profiles-")),
    )
  while (!measuring()) {
    assert.ok(Date.now() < deadline && child.exitCode === null, "The benchmark never started")
    await Bun.sleep(100)
  }
  await Bun.sleep(2000)
  child.kill("SIGINT")
  const { code } = await finished
  assert.notEqual(code, 0)
  assert.deepEqual(left(), [])
}

const [chrome] = await Promise.all([compares(), reportsUnmet(), opensOrigin(), stops()])
console.log(`Chromium ${chrome} passed startup benchmarks, unmet conditions and interruption`)
