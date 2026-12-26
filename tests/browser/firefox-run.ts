import { $ } from "bun"
import { packageManager } from "../../package.json" with { type: "json" }

const custom = process.argv.slice(2)
const commands = custom.length
  ? [custom]
  : [
      ["bun", "packages/lapel/test/cli/firefox.ts"],
      ["bun","packages/lapel/test/cli/firefox-native.ts"],
      ["bun", "tests/browser/firefox.ts"],
    ]

for (const version of ["153.0", "162.0.2"]) {
  console.log(`Building Firefox ${version} test image`)
  const image = await $`docker build -q -f tests/browser/Firefox.Dockerfile \
    --build-arg BUN_VERSION=${packageManager.split("@")[1]} \
    --build-arg FIREFOX_VERSION=${version} .`.text()

  // Native drivers own their private displays. Never pass the host display, home or clipboard.
  for (const command of commands) {
    console.log(`Firefox ${version}: ${command.join(" ")}`)
    await $`docker run --rm --init --network none --shm-size 1g \
      -e LAPEL_FIREFOX_NATIVE=1 ${image.trim()} ${command}`
  }
}
