import { runNative } from "./native.ts"

const custom = process.argv.slice(2)
const commands = custom.length
  ? [custom]
  : [
      ["bun", "packages/lapel/test/cli/firefox.ts"],
      ["bun", "packages/lapel/test/cli/firefox-native.ts"],
      ["bun", "packages/lapel/test/cli/browser-native-surfaces.ts"],
      ["bun", "packages/lapel/test/cli/command-proof.browser.ts"],
      ["bun", "packages/lapel/test/deferred/firefox.ts"],
      ["bun", "tests/browser/firefox.ts"],
    ]

// Cover the minimum version independently, then verify both targets on the stable release.
for (const firefox of [
  { version: "153.0", both: false },
  { version: "162.0.2", both: true },
]) {
  console.log(`Testing Firefox ${firefox.version}`)
  await runNative(commands, firefox)
}
