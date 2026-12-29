import { expect, test } from "bun:test"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { zipSync } from "fflate"
import { change, limits, median, p90, summarize, turns } from "../../src/cli/benchmark.ts"
import { startupSize } from "../../src/cli/benchmark-size.ts"
import type { Scenario } from "../../src/testing/benchmark.ts"

const packageRoot = join(import.meta.dir, "../..")
const cli = join(packageRoot, "src/cli/lapel.ts")
const fixture = join(packageRoot, "../../tests/browser/benchmark")

function files(root: string, contents: Record<string, string>) {
  for (const [path, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

/** A project outside the repository, so that Git and package lookups see only its own files. */
function project() {
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "lapel-benchmark-test-"))
  cpSync(fixture, temp.path, { recursive: true })
  files(temp.path, { "package.json": '{"name":"notes","type":"module"}', "bun.lock": "one" })
  mkdirSync(join(temp.path, "node_modules/@lapeljs"), { recursive: true })
  symlinkSync(packageRoot, join(temp.path, "node_modules/@lapeljs/core"))
  symlinkSync(
    realpathSync(join(packageRoot, "node_modules/effect")),
    join(temp.path, "node_modules/effect"),
  )
  return temp
}

/** Sizes only. No browser starts with both counts at zero. */
async function run(cwd: string, args: string[] = [], status = 0) {
  const child = Bun.spawn(
    [process.execPath, cli, "benchmark", "--cold", "0", "--warm", "0", ...args, "--json"],
    { cwd, stdout: "pipe", stderr: "pipe" },
  )
  const [output, errors] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(await child.exited, output).toBe(status)
  expect(errors).toBe("")
  // Reports carry names and numbers. Fixture contents and local paths stay out.
  expect(output).not.toContain("PRIVATE")
  expect(output).not.toContain(cwd)
  expect(output).not.toContain(realpathSync(tmpdir()))
  const report = JSON.parse(output)
  expect(report).toMatchObject({ schemaVersion: 1, command: "benchmark", ok: status === 0 })
  return report
}

function git(cwd: string, ...args: string[]) {
  const child = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
    { cwd },
  )
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  return child.stdout.toString().trim()
}

test("summaries use the median and a measured nearest-rank p90", () => {
  expect(median([30, 10, 20])).toBe(20)
  expect(median([40, 10, 20, 30])).toBe(25)
  expect(p90([5, 1, 4, 2, 3])).toBe(5)
  expect(p90(Array.from({ length: 20 }, (_, index) => index + 1))).toBe(18)
  const opens = [{ ready: 10.04 }, { ready: 20, shell: 5 }]
  expect(summarize(opens, ["shell", "ready", "shown"])).toEqual({
    shell: { median: 5, p90: 5, samples: [5] },
    ready: { median: 15, p90: 20, samples: [10, 20] },
  })
})

test("compared builds take turns going first", () => {
  expect([0, 1, 2].map((round) => turns(["current", "baseline"], round))).toEqual([
    ["current", "baseline"],
    ["baseline", "current"],
    ["current", "baseline"],
  ])
  expect(turns(["current"], 3)).toEqual(["current"])
})

test("limits report each declared budget and ignore slowdowns within the noise", () => {
  const scenario: Scenario = {
    kind: "newTab",
    name: "Notes",
    id: "NewTab",
    ready: [{ selector: "main" }],
    budget: { warm: { median: 100, p90: 150 }, startup: { gzip: 1000 } },
  }
  const measured = (now: number, before: number) => {
    const current = summarize([{ ready: now }], ["ready"])
    const baseline = summarize([{ ready: before }], ["ready"])
    return {
      startup: { current: { bytes: 9000, gzip: 1001, files: [] } },
      warm: { current, baseline, change: change(current, baseline) },
    }
  }
  const failed = (now: number, before: number) =>
    limits(scenario, measured(now, before), { warm: 20, cold: 20 })
      .filter(({ ok }) => !ok)
      .map(({ limit, actual }) => [limit, actual])
  expect(failed(120, 80)).toEqual([
    ["budget.startup.gzip", 1001],
    ["budget.warm.median", 120],
    ["regression.warm", 50],
  ])
  // 40% later, and only 4 ms.
  expect(failed(14, 10)).toEqual([["budget.startup.gzip", 1001]])
  expect(failed(80, 120)).toEqual([["budget.startup.gzip", 1001]])
  // Nothing was opened cold, so its limit has no result to report.
  expect(
    limits(scenario, measured(80, 80), { cold: 20 }).some(({ limit }) => limit.includes("cold")),
  ).toBe(false)
})

test("startup size follows preloads and static imports and leaves later code out", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-startup-"))
  files(temp.path, {
    "manifest.json": JSON.stringify({
      version: "1",
      chrome_url_overrides: { newtab: "pages/tab.html" },
      action: { default_popup: "popup.html" },
      content_scripts: [
        { js: ["content/Reader.js"], css: ["reader.css"] },
        { js: ["content/Other.js"] },
      ],
    }),
    "pages/tab.html": `<link rel="modulepreload" href="tab/shared.js"><link rel="stylesheet" href="/tab.css">
      <link rel="icon" href="icon.png"><script type="module" src="./tab.js"></script>
      <script src="https://example.test/remote.js"></script>`,
    "pages/tab.js": `import{a}from"./tab/shared.js";import("./tab/lazy.js");new Worker("/compute/Highlighter.js")`,
    "pages/tab/shared.js": `export*from"./deep.js"`,
    "pages/tab/deep.js": "export const a=1",
    "pages/tab/lazy.js": "export{}",
    "tab.css": "main{}",
    "popup.html": "<p>Static</p>",
    "content/Reader.js": "1",
    "content/Other.js": "2",
    "reader.css": "p{}",
  })
  const startup = (kind: Scenario["kind"], id: string) =>
    startupSize(temp.path, { kind, id })
      ?.files.map(({ file }) => file)
      .sort()
  expect(startup("newTab", "NewTab")).toEqual([
    "pages/tab.js",
    "pages/tab/deep.js",
    "pages/tab/shared.js",
    "tab.css",
  ])
  expect(startup("content", "Reader")).toEqual(["content/Reader.js", "reader.css"])
  // A build that names its files another way is compared by all of its scripts.
  expect(startup("content", "Viewer")).toEqual([
    "content/Other.js",
    "content/Reader.js",
    "reader.css",
  ])
  expect(startup("popup", "Panel")).toBeUndefined()
})

test("the command checks declarations and size budgets without a browser", async () => {
  using temp = project()
  const before = readdirSync(temp.path).sort()
  const report = await run(temp.path)
  expect(report).toMatchObject({
    target: "chrome",
    version: "1",
    rounds: { cold: 0, warm: 0 },
    scenarios: [
      { name: "LongNote", kind: "newTab", id: "Editor" },
      { name: "CopyPage", kind: "popup", id: "Panel" },
      { name: "ArticleOutline", kind: "content", id: "Outline" },
    ],
    limits: [{ scenario: "LongNote", limit: "budget.startup.gzip", unit: "bytes", ok: true }],
  })
  expect(report.scenarios[0].startup.current.files).toEqual([
    { file: "newtab.js", bytes: expect.any(Number), gzip: expect.any(Number) },
  ])
  expect(report.scenarios[0]).not.toHaveProperty("warm")
  expect(readdirSync(temp.path).sort()).toEqual(before)

  const [unknown, ...invalid] = await Promise.all([
    run(temp.path, ["--scenario", "PRIVATE"], 1),
    run(temp.path, ["--warm", "-1"], 1),
  ])
  expect(unknown).toMatchObject({
    code: "LAPEL_BENCHMARK_SCENARIO",
    expected: ["LongNote", "CopyPage", "ArticleOutline"],
  })
  expect(invalid[0]).toMatchObject({ code: "LAPEL_ARGUMENTS" })
})

const declarations: [string, (suite: string) => string, object][] = [
  [
    "an exceeded budget keeps the measurements",
    (suite) => suite.replace("gzip: 200_000", "gzip: 10"),
    {
      code: "LAPEL_BENCHMARK_LIMIT",
      limits: [{ limit: "budget.startup.gzip", allowed: 10, ok: false }],
      scenarios: [{ name: "LongNote" }, { name: "CopyPage" }, { name: "ArticleOutline" }],
    },
  ],
  [
    "an invalid field is named without its value",
    (suite) => suite.replace("enabled: true", 'enabled: "PRIVATE"'),
    { code: "LAPEL_BENCHMARK_INVALID", field: expect.stringMatching(/^scenarios\.1/) },
  ],
  [
    "scenario names are unique",
    (suite) => suite.replace('"CopyPage"', '"LongNote"'),
    { code: "LAPEL_BENCHMARK_INVALID", field: "scenarios" },
  ],
  [
    "a file that throws is reported without its error",
    () => 'throw new Error("PRIVATE")',
    { code: "LAPEL_BENCHMARK_LOAD", source: "lapel.benchmarks.ts" },
  ],
  [
    "a scenario targets a resource the extension declares",
    (suite) => suite.replace('"LongNote", Editor', '"LongNote", { ...Editor, id: "Missing" }'),
    { code: "LAPEL_BENCHMARK_RESOURCE", resource: "Missing" },
  ],
]
test.each(declarations)("%s", async (_, edit, expected) => {
  using temp = project()
  const suite = join(temp.path, "lapel.benchmarks.ts")
  const source = readFileSync(suite, "utf8")
  const edited = edit(source)
  expect(edited).not.toBe(source)
  writeFileSync(suite, edited)
  expect(await run(temp.path, [], 1)).toMatchObject(expected)
})

test("compares with a folder, a ZIP or a committed revision and leaves them unchanged", async () => {
  using temp = project()
  const { path } = temp
  files(path, { ".gitignore": "node_modules\nold\nold.zip\n" })
  git(path, "init", "-q")
  git(path, "add", ".")
  git(path, "commit", "-qm", "First")
  const commit = git(path, "rev-parse", "HEAD")

  const built = Bun.spawnSync([process.execPath, cli, "build", "--outdir", "old"], { cwd: path })
  expect(built.exitCode, built.stderr.toString()).toBe(0)
  const old = join(path, "old")
  files(old, { "_metadata/verified_contents.json": "[]" })
  const packed = ["manifest.json", "newtab.html", "newtab.js", "popup.html", "popup.js"]
  const zip = Object.fromEntries(
    [...packed, "content/Outline.js"].map((name) => [name, readFileSync(join(old, name))]),
  )
  writeFileSync(join(path, "old.zip"), zipSync(zip))

  // Grow the page after the commit and the build.
  const page = join(path, "editor.ts")
  const grown = JSON.stringify("PRIVATE ".repeat(20_000))
  writeFileSync(
    page,
    readFileSync(page, "utf8").replace('h.h1("Notes")', `h.h1("Notes"), h.p(${grown})`),
  )
  const compare = (value: string, status = 0) => run(path, ["--compare", value], status)
  const [folder, archive, revision] = await Promise.all([
    compare("old"),
    compare("old.zip"),
    compare("HEAD"),
  ])
  for (const report of [folder, archive, revision]) {
    const [{ startup }] = report.scenarios
    expect(startup.current.bytes - startup.baseline.bytes).toBeGreaterThan(150_000)
    expect(startup.percent).toBeGreaterThan(0)
    expect(report.scenarios[1].startup.percent).toBe(0)
  }
  expect(folder.baseline).toEqual({ kind: "build", version: "1" })
  expect(archive.baseline).toEqual({ kind: "build", version: "1" })
  expect(revision.baseline).toEqual({ kind: "ref", ref: "HEAD", commit, version: "1" })
  expect(existsSync(join(old, "_metadata"))).toBe(true)
  expect(git(path, "status", "--porcelain")).toBe("M editor.ts")
  expect(git(path, "worktree", "list").split("\n")).toHaveLength(1)

  // Installed packages belong to the lockfile that installed them.
  writeFileSync(join(path, "bun.lock"), "two")
  // A folder that Chrome would refuse is named as the problem.
  files(path, { "partial/manifest.json": readFileSync(join(old, "manifest.json"), "utf8") })
  writeFileSync(join(path, "bad.zip"), zipSync({ "../PRIVATE.js": new Uint8Array([1]) }))
  const refused = await Promise.all([
    compare("HEAD", 1),
    compare("origin/PRIVATE", 1),
    compare("bad.zip", 1),
    compare("partial", 1),
  ])
  for (const report of refused)
    expect(report).toMatchObject({ code: "LAPEL_BENCHMARK_BASELINE", phase: "benchmark" })
  expect(refused[0].message).toContain("lockfile")
  expect(existsSync(join(dirname(path), "PRIVATE.js"))).toBe(false)
})
