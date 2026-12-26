import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import { sessionStatus } from "../../../src/cli/dev/client.ts"
import { dev } from "../../../src/cli/dev/index.ts"

test("edits during a failed initial build coalesce and interruption cancels the next build", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "watch-"))
  const entry = join(tmp.path, "extension.ts")
  const outdir = join(tmp.path, "build")
  writeFileSync(entry, "first")
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const next = Promise.withResolvers<AbortSignal>()
  const attempts: string[] = []
  async function rebuild(signal: AbortSignal) {
    attempts.push(readFileSync(entry, "utf8"))
    if (attempts.length === 1) {
      started.resolve()
      await release.promise
      throw new Error("Initial fixture failure")
    }
    next.resolve(signal)
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()))
  }

  const fiber = Effect.runFork(dev({ entry, outdir, rebuild, headless: true }))
  try {
    await started.promise
    writeFileSync(entry, "second")
    await Bun.sleep(200)
    writeFileSync(`${entry}.new`, "third")
    renameSync(`${entry}.new`, entry)
    await Bun.sleep(200)
    expect(attempts).toEqual(["first"])
    release.resolve()
    const signal = await next.promise
    expect(attempts).toEqual(["first", "third"])
    expect(signal.aborted).toBe(false)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(signal.aborted).toBe(true)
  } finally {
    release.resolve()
    await Effect.runPromise(Fiber.interrupt(fiber))
  }
})

test("dev --json reports a redacted build failure across processes and cleans up on SIGTERM", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "watch-"))
  const entry = join(tmp.path, "extension.ts")
  writeFileSync(entry, 'console.log("CANARY_PRIVATE_LOG"); throw new Error("CANARY_PRIVATE_CAUSE")')
  const cli = join(import.meta.dir, "../../../src/cli/lapel.ts")
  const child = Bun.spawn([process.execPath, cli, "dev", entry, "--json", "--headless"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill("SIGTERM"), 4000)
  const stderr = new Response(child.stderr).text()
  let output = ""
  try {
    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    while (!output.includes('"event":"failed"')) {
      const { value, done } = await reader.read()
      if (done) break
      output += decoder.decode(value, { stream: true })
    }
    const events = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(events.map(({ event }) => event)).toEqual(["building", "failed"])
    const state = await sessionStatus(entry)
    expect(state).toMatchObject({ loaded: null, built: null, stale: true })
    expect(events[1]).toMatchObject({
      schemaVersion: 1,
      command: "dev",
      ok: false,
      source: state?.source,
      diagnostic: { code: "LAPEL_DEV_BUILD" },
    })
    expect(output).not.toContain("CANARY")
    expect(output).not.toContain(tmp.path)
  } finally {
    clearTimeout(timer)
    child.kill("SIGTERM")
    await child.exited
  }
  expect(await stderr).not.toContain("CANARY")
  expect(await sessionStatus(entry)).toBeNull()
})
