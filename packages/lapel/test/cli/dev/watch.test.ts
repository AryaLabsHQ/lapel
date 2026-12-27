import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Console, Effect, Fiber } from "effect"
import { sessionStatus } from "../../../src/cli/dev/client.ts"
import { dev } from "../../../src/cli/dev/index.ts"
import { sourceRevision } from "../../../src/cli/revision.ts"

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

test.each(["SIGTERM", "SIGHUP"] as const)(
  "dev --json redacts failures and cleans up on %s before launching Chrome",
  async (signal) => {
    using tmp = mkdtempDisposableSync(join(import.meta.dir, "watch-"))
    const entry = join(tmp.path, "extension.ts")
    writeFileSync(
      entry,
      'console.log("CANARY_PRIVATE_LOG"); throw new Error("CANARY_PRIVATE_CAUSE")',
    )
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
      child.kill(signal)
      await child.exited
    }
    expect(await stderr).not.toContain("CANARY")
    expect(await sessionStatus(entry)).toBeNull()
  },
)

test("a failed scan during build and error reporting leaves dev running for the same revision", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "watch-"))
  const entry = join(tmp.path, "extension.ts")
  const outdir = join(tmp.path, "build")
  writeFileSync(entry, "source")
  const source = sourceRevision(entry)
  const recovered = Promise.withResolvers<void>()
  const first = Promise.withResolvers<void>()
  let readable = false
  const failures: (string | null)[] = []
  let attempts = 0
  const fiber = Effect.runFork(
    dev({
      entry,
      outdir,
      json: true,
      readRevision() {
        if (!readable) throw new Error("CANARY_READ_FAILURE")
        return source
      },
      async rebuild(signal) {
        if (++attempts === 1) {
          readable = false
          throw new Error("CANARY_BUILD_FAILURE")
        }
        recovered.resolve()
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()))
      },
    }).pipe(
      Effect.provideService(Console.Console, {
        ...console,
        log(message) {
          const data = JSON.parse(String(message))
          if (data.event !== "failed") return
          failures.push(data.source)
          if (failures.length === 1) first.resolve()
          else readable = true
        },
      }),
    ),
  )
  try {
    await first.promise
    expect(await sessionStatus(entry)).toMatchObject({ source: null, stale: true })
    await Bun.sleep(550)
    expect(failures).toEqual([null])
    readable = true
    await recovered.promise
    expect(failures).toEqual([null, source])
    expect(attempts).toBe(2)
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber))
  }
})

test("a child-only snapshot mismatch retries after the temporary file disappears", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "watch-"))
  const entry = join(tmp.path, "extension.ts")
  const outdir = join(tmp.path, "dist")
  writeFileSync(
    entry,
    `
    import {existsSync, writeFileSync} from "node:fs"
    import {join} from "node:path"
    import {Effect} from "effect"
    import {Extension} from "@lapeljs/core"
    if (!existsSync(join(import.meta.dir,".first"))) writeFileSync(join(import.meta.dir,"temporary"),"")
    export default Extension.make("Example",{name:"Browser",version:"1"}, Effect.void)
  `,
  )
  const source = sourceRevision(entry)
  const events: string[] = []
  let launched = false
  await Effect.runPromiseExit(
    dev(
      {
        entry,
        outdir,
        json: true,
        readRevision: () => source,
      },
      async () => {
        launched = true
        throw new Error("Stop at the first successful build")
      },
    ).pipe(
      Effect.provideService(Console.Console, {
        ...console,
        log(message) {
          const { event } = JSON.parse(String(message))
          events.push(event)
          if (event === "failed") renameSync(join(tmp.path, "temporary"), join(tmp.path, ".first"))
        },
      }),
      Effect.timeout("6 seconds"),
    ),
  )
  expect(events).toEqual(["building", "failed", "building"])
  expect(launched).toBe(true)
}, 8000)

test.each(["restored", "missing", "unrelated error"])(
  "only a missing module gets one delayed compile retry (%s)",
  async (scenario) => {
    using tmp = mkdtempDisposableSync(join(import.meta.dir, "watch-"))
    const entry = join(tmp.path, "extension.ts")
    const dependency = join(tmp.path, "dependency.ts")
    const hidden = join(tmp.path, ".saving")
    const outdir = join(tmp.path, "dist")
    writeFileSync(dependency, "export const name = 'Fixture'")
    writeFileSync(
      entry,
      scenario === "unrelated error"
        ? 'throw new Error("ERR_MODULE_NOT_FOUND")'
        : `
        import { Effect } from "effect"
        import { Extension } from "@lapeljs/core"
        import { name } from "./dependency.ts"
        export default Extension.make("Example",{name,version:"1"},Effect.void)
      `,
    )
    // The parent observes identical source bytes at every poll. Only the child sees the gap.
    const source = sourceRevision(entry)
    const finished = Promise.withResolvers<void>()
    const events: string[] = []
    let launches = 0
    let failedAt = 0
    let retryAt = 0
    const fiber = Effect.runFork(
      dev(
        {
          entry,
          outdir,
          json: true,
          readRevision: () => source,
        },
        async () => {
          launches++
          finished.resolve()
          throw new Error("Stop after compilation")
        },
      ).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log(message) {
            const { event } = JSON.parse(String(message))
            events.push(event)
            if (event === "building") {
              if (events.length === 1) renameSync(dependency, hidden)
              else retryAt = Date.now()
            } else if (event === "failed") {
              if (scenario === "restored" && events.length === 2) renameSync(hidden, dependency)
              if (events.length === 2) failedAt = Date.now()
              if (scenario === "unrelated error" || events.length === 4) finished.resolve()
            }
          },
        }),
      ),
    )
    try {
      await finished.promise
      if (scenario === "restored") {
        expect(sourceRevision(entry)).toBe(source)
        expect(launches).toBe(1)
        expect(events).toEqual(["building", "failed", "building"])
      } else {
        // Wait through the next possible retry window, including the watcher tick.
        await Bun.sleep(850)
        expect(launches).toBe(0)
        expect(await sessionStatus(entry)).toMatchObject({ stale: true, loaded: null })
        expect(events).toEqual(
          scenario === "missing"
            ? ["building", "failed", "building", "failed"]
            : ["building", "failed"],
        )
      }
      if (scenario !== "unrelated error") expect(retryAt).toBeGreaterThan(failedAt)
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber))
    }
  },
  8000,
)
