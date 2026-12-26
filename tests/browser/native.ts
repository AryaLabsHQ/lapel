import { $ } from "bun"
import { devDependencies, packageManager } from "../../package.json" with { type: "json" }

export async function runNative(commands: string[][]) {
  const image = await $`docker build -q --target native -f tests/browser/Dockerfile \
    --build-arg BUN_VERSION=${packageManager.split("@")[1]} \
    --build-arg PLAYWRIGHT_VERSION=${devDependencies.playwright} .`.text()

  // Never share a profile, clipboard or display between runs.
  for (const command of commands) {
    await $`docker run --rm --init --network none --shm-size 1g \
      -e LAPEL_TEST_NO_SANDBOX=1 ${image.trim()} ${command}`
  }
}

if (import.meta.main) {
  await runNative([["bun", "examples/markdown-it/test/native.ts", "chrome"]])
}
