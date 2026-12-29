import { $ } from "bun"
import { devDependencies, packageManager } from "../../package.json" with { type: "json" }

export async function runNative(
  commands: string[][],
  firefox?: { version: string; both: boolean },
) {
  const image = await $`docker build -q --target native -f tests/browser/Dockerfile \
    --build-arg BUN_VERSION=${packageManager.split("@")[1]} \
    --build-arg PLAYWRIGHT_VERSION=${devDependencies.playwright} \
    --build-arg ENGINE=${firefox ? "firefox" : "chrome"} \
    --build-arg FIREFOX_VERSION=${firefox?.version ?? ""} .`.text()

  // Never share a profile, clipboard or display between runs.
  const env = ["-e", "LAPEL_TEST_NO_SANDBOX=1"]
  if (firefox) env.push("-e", "LAPEL_FIREFOX_NATIVE=1")
  if (firefox?.both) env.push("-e", "LAPEL_BOTH=1")
  for (const command of commands) {
    console.log(command.join(" "))
    await $`docker run --rm --init --network none --shm-size 1g \
      ${env} ${image.trim()} ${command}`
  }
}

if (import.meta.main) {
  await runNative([
    ["bun", "examples/markdown-it/test/native.ts", "chrome"],
    ["bun", "packages/lapel/test/cli/browser-native-surfaces.ts"],
  ])
}
