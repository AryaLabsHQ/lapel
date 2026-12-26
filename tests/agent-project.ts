import assert from "node:assert/strict"
import { copyFileSync, cpSync, existsSync, mkdtempDisposableSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"

// Keep workspace resolution, but never attach to or edit a developer's example.
export function agentProject() {
  const root = resolve(import.meta.dir, "..")
  const example = join(root, "examples/markdown-it")
  const project = mkdtempDisposableSync(join(root, ".lapel-agent-"))
  try {
    // Copy editable files by value, even when a checkout uses file symlinks.
    for (const file of ["extension.ts", "package.json", "lapel.tests.ts", "tsconfig.json"]) {
      const source = join(example, file)
      if (file !== "tsconfig.json" || existsSync(source))
        copyFileSync(source, join(project.path, file))
    }
    for (const folder of ["src", "test", "public"]) {
      cpSync(join(example, folder), join(project.path, folder), { recursive: true })
    }
    symlinkSync(join(example, "node_modules"), join(project.path, "node_modules"), "dir")
    return project
  } catch (error) {
    project[Symbol.dispose]()
    throw error
  }
}

export async function* events(stream: ReadableStream<Uint8Array>) {
  let buffered = ""
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    const lines = (buffered + decoder.decode(chunk, { stream: true })).split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines) {
      const event = JSON.parse(line)
      assert.equal(event.ok, true, line)
      if (event.event === "loaded" || event.event === "reloaded") yield event
    }
  }
  throw new Error("Development session closed before a successful load")
}

// A test archive need not be a checkout. Keep user config, hooks and index
// overrides out of the disposable repository that owns the test baseline.
export function commitFixture(
  directory: ReturnType<typeof mkdtempDisposableSync>,
  ...sources: [string, ...string[]]
) {
  const cwd = directory.path
  assert.ok(!existsSync(join(cwd, ".git")))
  function git(...args: string[]) {
    const child = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    })
    assert.equal(child.exitCode, 0, child.stderr.toString())
    return child.stdout.toString().trim()
  }
  git("init", "--quiet", "--template=")
  git("add", "--", ...sources)
  git(
    "-c",
    "user.name=Lapel Test",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "test: record fixture baseline",
  )
  return git("rev-parse", "HEAD")
}
