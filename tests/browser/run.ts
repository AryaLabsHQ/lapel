import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdir, mkdtempDisposable, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { $ } from "bun"
import { version as playwright } from "playwright/package.json" with { type: "json" }
import { packageManager } from "../../package.json" with { type: "json" }
import { chromiumVersion } from "../../packages/lapel/src/cli/offline/environment.ts"
import { localDocker, reusableImage } from "../../packages/lapel/src/cli/offline/images.ts"
import { digest } from "../../packages/lapel/src/cli/revision.ts"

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
  const docker = await localDocker()
  const file = resolve("tests/browser/Dockerfile")
  const bun = packageManager.split("@")[1]
  assert.ok(bun)
  const args = { BUN_VERSION: bun, PLAYWRIGHT_VERSION: playwright }
  const inputs = digest(JSON.stringify([readFileSync(file, "utf8"), args]))
  const context = join(scratch.path, "context")
  await mkdir(context)
  // Only pinned tools, with the sources mounted at run time. Kept for the next run.
  const image = await reusableImage(
    docker,
    { kind: "harness", target: "chrome", inputs, version: chromiumVersion() },
    `lapel-harness:fixtures-${inputs}`,
    { file, context, stage: "fixtures", args, stderr: "inherit" },
  )
  await $`${docker} run --rm --init --network none --shm-size 512m \
    -v ${resolve("tests/browser")}:/work/tests/browser:ro \
    -v ${extension}:/work/${directory}:ro \
    ${image.id} xvfb-run -a env LAPEL_XVFB=1 bun ${test}`
}
