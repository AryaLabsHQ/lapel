import assert from "node:assert/strict"
import { mkdtempDisposable, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { $ } from "bun"
import { version as playwright } from "playwright/package.json" with { type: "json" }
import { packageManager } from "../../package.json" with { type: "json" }

const fixture = process.argv[2]
if (fixture !== "shortcut" && fixture !== "runtime" && fixture !== "markdown") {
  throw new Error("Choose a browser fixture: shortcut, runtime or markdown")
}

const directory = {
  shortcut: "examples/shortcut/dist",
  runtime: "packages/lapel/test/runtime-browser/dist",
  markdown: "examples/markdown-it/dist",
}[fixture]

await using scratch = await mkdtempDisposable(join(tmpdir(), "lapel-browser-"))
const cwd = fixture === "markdown" ? scratch.path : process.cwd()
const extension = resolve(cwd, directory)

if (fixture === "markdown") {
  // A fresh destination makes it impossible to pick up an older package or a dev build.
  const build = join(scratch.path, "bundle")
  await $`bun lapel zip examples/markdown-it/extension.ts --outdir ${build}`
  const files = (await readdir(scratch.path)).filter((name) => name.endsWith(".zip"))
  const [file] = files
  assert.ok(file && files.length === 1, "Expected exactly one Markdown It package")
  const archive = new Bun.Archive(Bun.file(join(scratch.path, file)))
  await archive.extract(extension)
}

// Native keys must always target a new disposable display, including inside Docker.
const test = `tests/browser/${fixture}.ts`
if (process.platform === "linux") {
  await $`xvfb-run -a env LAPEL_XVFB=1 bun ${resolve(test)}`.cwd(cwd)
} else {
  const dockerfile = Bun.file("tests/browser/Dockerfile")
  const image =
    await $`docker build -q --build-arg BUN_VERSION=${packageManager.split("@")[1]} --build-arg PLAYWRIGHT_VERSION=${playwright} - < ${dockerfile}`.text()
  await $`docker run --rm --init --network none --shm-size 512m \
    -v ${resolve("tests/browser")}:/work/tests/browser:ro \
    -v ${extension}:/work/${directory}:ro \
    ${image.trim()} xvfb-run -a env LAPEL_XVFB=1 bun ${test}`
}
