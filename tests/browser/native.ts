import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { devDependencies, packageManager } from "../../package.json" with { type: "json" }
import { chromiumVersion } from "../../packages/lapel/src/cli/offline/environment.ts"
import {
  interruptible,
  localDocker,
  runImage,
} from "../../packages/lapel/src/cli/offline/images.ts"
import { digest } from "../../packages/lapel/src/cli/revision.ts"

export async function runNative(
  commands: string[][],
  firefox?: { version: string; both: boolean },
) {
  const root = resolve(import.meta.dir, "../..")
  const file = join(root, "tests/browser/Dockerfile")
  const target = firefox ? "firefox" : "chrome"
  const bun = packageManager.split("@")[1]
  assert(bun)
  const args = {
    BUN_VERSION: bun,
    PLAYWRIGHT_VERSION: devDependencies.playwright,
    ENGINE: target,
    FIREFOX_VERSION: firefox?.version ?? "",
  }

  await interruptible(async (signal) => {
    const docker = await localDocker(signal)
    // The image holds this checkout's sources, so it goes when the run ends.
    await using image = await runImage(
      docker,
      {
        kind: "harness",
        target,
        inputs: digest(JSON.stringify([readFileSync(file, "utf8"), args])),
        version: firefox?.version ?? chromiumVersion(),
      },
      { file, context: root, stage: "native", args, stderr: "inherit", timeout: 1_800_000 },
      signal,
      () => console.warn("The harness image was not removed. See bun lapel browsers prune."),
    )

    // Never share a profile, clipboard or display between runs.
    const env = ["-e", "LAPEL_TEST_NO_SANDBOX=1"]
    if (firefox) env.push("-e", "LAPEL_FIREFOX_NATIVE=1")
    if (firefox?.both) env.push("-e", "LAPEL_BOTH=1")
    for (const command of commands) {
      signal.throwIfAborted()
      console.log(command.join(" "))
      const run = Bun.spawn(
        [
          ...docker,
          "run",
          "--rm",
          "--init",
          "--network",
          "none",
          "--shm-size",
          "1g",
          ...env,
          image.id,
          ...command,
        ],
        { stdin: "ignore", stdout: "inherit", stderr: "inherit", signal },
      )
      assert.equal(await run.exited, 0, `${command.join(" ")} failed`)
    }
  })
}

if (import.meta.main) {
  await runNative([
    ["bun", "examples/markdown-it/test/native.ts", "chrome"],
    ["bun", "packages/lapel/test/cli/browser-native-surfaces.ts"],
    ["bun", "packages/lapel/test/cli/command-proof.browser.ts"],
  ])
}
