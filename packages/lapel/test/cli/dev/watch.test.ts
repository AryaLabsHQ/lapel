import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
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
