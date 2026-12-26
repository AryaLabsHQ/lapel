import { expect, test } from "bun:test"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

for (const [mode, worker, file, target] of [
  ["plan", "plan-worker.ts", "extension.ts"],
  ["catalog", "test-worker.ts", "lapel.tests.ts"],
  ["test", "test-worker.ts", "lapel.tests.ts"],
  ["Chrome build", "dev/build.ts", "extension.ts", "chrome"],
  ["Firefox build", "dev/build.ts", "extension.ts", "firefox"],
  ["catalog with a lingering timer", "test-worker.ts", "lapel.tests.ts"],
] as const) {
  test(`${mode} exits when its parent disconnects`, async () => {
    using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-ipc-"))
    const timer = mode === "catalog with a lingering timer"
    const entry = join(temp.path, file)
    writeFileSync(
      entry,
      timer
        ? "setInterval(() => {}, 60_000); export default []"
        : `process.send("entered"); await new Promise(resolve => setTimeout(resolve, 60_000)); export default []`,
    )
    const args = [process.execPath, join(import.meta.dir, "../../src/cli", worker)]
    if (mode === "plan") args.push("inspect")
    args.push(entry)
    if (target)
      args.push(
        join(temp.path, "dist"),
        "a".repeat(64),
        target,
        target === "firefox" ? crypto.randomUUID() : "",
      )
    if (mode === "test") args.push("Page/Copy", "story")
    const entered = Promise.withResolvers<void>()
    const child = Bun.spawn(args, {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
      timeout: 5000,
      ipc(message) {
        if (message === "entered" || (timer && Array.isArray(message))) entered.resolve()
      },
    })
    try {
      await Promise.race([entered.promise, child.exited])
      expect(child.exitCode).toBeNull()
      child.disconnect()
      expect(await child.exited).toBe(1)
      expect(child.signalCode).toBeNull()
    } finally {
      child.kill("SIGKILL")
      await child.exited
    }
  }, 10_000)
}
